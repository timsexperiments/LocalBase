package infer

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/timsexperiments/LocalBase/internal/auth"
	"github.com/timsexperiments/LocalBase/internal/catalog"
	"github.com/timsexperiments/LocalBase/internal/gateway/httpx"
	"github.com/timsexperiments/LocalBase/internal/library"
	"github.com/timsexperiments/LocalBase/internal/memory"
	"github.com/timsexperiments/LocalBase/internal/otlp"
	"github.com/timsexperiments/LocalBase/internal/root"
	"github.com/timsexperiments/LocalBase/internal/runtime"
	"github.com/timsexperiments/LocalBase/internal/store"
	"github.com/timsexperiments/LocalBase/internal/structuredoutput"
	"github.com/timsexperiments/LocalBase/internal/video"
	"github.com/timsexperiments/LocalBase/internal/voices"
)

// Handler serves the /v1 inference routes for one gateway: chat, embeddings, systemone and the
// model list, with the relay and the request checks they share.
type Handler struct {
	opts Options
}

// Options are what Handler needs from the gateway. SpeechBusyFor, RelayBodyLimit and
// StreamIdleLimit are test seams (WAVE2 step 6): 0 is the default.
type Options struct {
	Store    *store.Store
	Root     *root.Root
	Catalog  *catalog.Catalog
	MemoryGB int
	Runtimes runtime.Set
	Log      *slog.Logger
	Otel     *otlp.Runtime // nil: no traces
	NoAuth   bool
	Library  *library.Library // nil: no imported models
	Voices   *voices.Store    // nil: only the built-in voices
	// SpeechBusyFor is how long a busy tts-server is waited out; 0 is speechTimeout (tests).
	SpeechBusyFor time.Duration
	// RelayBodyLimit and StreamIdleLimit are the relay's limits; 0 is relayBodyLimit or
	// streamIdleLimit (tests).
	RelayBodyLimit  int
	StreamIdleLimit time.Duration
	// VideoJobs holds the video jobs; Guard is the route table's permission check, Unmatched answers
	// a path no route has, and RecordVideoJob counts a job when it ends.
	VideoJobs      *video.Manager
	Guard          func(permission string, next http.HandlerFunc) http.HandlerFunc
	Unmatched      http.HandlerFunc
	RecordVideoJob func(p *auth.Principal, model string, status int, d time.Duration)
	// ImportedTask is an imported model's LLM task, and ReportReads answers what couldn't be read.
	ImportedTask func(ctx context.Context, id string) (string, error)
	ReportReads  func(w http.ResponseWriter, problems []*store.ReadError)
}

// NewHandler returns the /v1 inference routes for o.
func NewHandler(o Options) *Handler { return &Handler{opts: o} }

// --- inference telemetry -------------------------------------------------------

// inference records one admitted request's content-free outcome as the
// `inference.completed` event (TS InferenceTelemetry).
type inference struct {
	h                      *Handler
	modality, modelID      string
	spec                   *catalog.Spec
	requestID              string
	started                time.Time
	queueWait              time.Duration
	active, slots, waiting int
	streaming              bool
	prepareMs              *float64
	schemaValidation       string
	schemaSkipReasons      string
	upstreamStatus         int
	promptTokens           *float64
	completionTokens       *float64
	totalTokens            *float64
	promptMs, predictedMs  *float64
	finishReasons          map[string]bool
	finished               bool
	// span is the localbase.inference span and ctx carries it.
	span *otlp.Span
	ctx  context.Context
	// hooks tell a detached run (§21) how the request ended.
	hooks *httpx.RunHooks
}

var knownFinishReasons = []string{"stop", "length", "tool_calls", "content_filter", "function_call"}

func finiteNonNeg(v any) *float64 {
	f, ok := number(v)
	if !ok || f < 0 || math.IsInf(f, 0) || math.IsNaN(f) {
		return nil
	}
	return &f
}

// observe reads usage, timings and finish reasons from a validated backend
// body or stream event.
func (t *inference) observe(v map[string]any) {
	if choices, ok := v["choices"].([]any); ok {
		for _, c := range choices {
			ch, _ := c.(map[string]any)
			if fr, ok := ch["finish_reason"].(string); ok {
				if !contains(knownFinishReasons, fr) {
					fr = "unknown"
				}
				if t.finishReasons == nil {
					t.finishReasons = map[string]bool{}
				}
				t.finishReasons[fr] = true
			}
		}
	}
	if u, ok := v["usage"].(map[string]any); ok {
		if p := finiteNonNeg(u["prompt_tokens"]); p != nil {
			t.promptTokens = p
		}
		if p := finiteNonNeg(u["completion_tokens"]); p != nil {
			t.completionTokens = p
		}
		if p := finiteNonNeg(u["total_tokens"]); p != nil {
			t.totalTokens = p
		}
	}
	if tm, ok := v["timings"].(map[string]any); ok {
		if p := finiteNonNeg(tm["prompt_ms"]); p != nil {
			t.promptMs = p
		}
		if p := finiteNonNeg(tm["predicted_ms"]); p != nil {
			t.predictedMs = p
		}
	}
}

// begin starts the inference span under the request's server span, with
// the admission facts (TS InferenceTelemetry constructor).
func (t *inference) begin(ctx context.Context, method string) {
	if t.hooks == nil {
		t.hooks = httpx.RunHooksFrom(ctx)
	}
	if t.ctx != nil {
		return
	}
	t.ctx, t.span = t.h.opts.Otel.Start(ctx, "localbase.inference", otlp.KindInternal, "http.request.method", method)
	sp := t.span
	sp.SetAttr("localbase.inference.model_id", t.modelID)
	sp.SetAttr("localbase.inference.runtime.name", runtimeNames[t.modality])
	if t.spec != nil {
		sp.SetAttr("localbase.inference.artifact.revision", t.revision())
		sp.SetAttr("localbase.inference.model.quantization", t.spec.Quant)
	}
	sp.SetAttr("localbase.inference.admission.active", t.active)
	sp.SetAttr("localbase.inference.admission.slots", t.slots)
	sp.SetAttr("localbase.inference.admission.waiting", t.waiting)
	sp.SetAttr("localbase.request_id", t.requestID)
	sp.SetAttr("localbase.inference.queue.duration_ms", httpx.Milliseconds(t.queueWait))
	if t.prepareMs != nil {
		sp.SetAttr("localbase.inference.json_schema.requested", true)
		sp.SetAttr("localbase.inference.json_schema.native_mode", "requested")
		sp.SetAttr("localbase.inference.json_schema.preparation.duration_ms", *t.prepareMs)
	}
}

// revision is the artifact revision the model was installed from.
func (t *inference) revision() string {
	rev := t.spec.RepositoryRevision
	var src struct{ Revision string }
	if json.Unmarshal(t.spec.Primary().Source, &src) == nil && src.Revision != "" {
		rev = src.Revision
	}
	return rev
}

// serverTiming is the Server-Timing header for non-streaming responses.
func (t *inference) serverTiming() string {
	if t.streaming {
		return ""
	}
	var parts []string
	parts = append(parts, fmt.Sprintf("queue;dur=%.2f", httpx.Milliseconds(t.queueWait)))
	if t.prepareMs != nil {
		parts = append(parts, fmt.Sprintf("prepare;dur=%.2f", *t.prepareMs))
	}
	if t.promptMs != nil {
		parts = append(parts, fmt.Sprintf("prompt;dur=%.2f", *t.promptMs))
	}
	if t.predictedMs != nil {
		parts = append(parts, fmt.Sprintf("generation;dur=%.2f", *t.predictedMs))
	}
	return strings.Join(parts, ", ")
}

func (t *inference) finish(outcome string, status int, source string) {
	if t.finished {
		return
	}
	t.finished = true
	t.hooks.Finish(source)
	t.noteUsage(outcome, status)
	attrs := []any{"model_id", t.modelID}
	if t.spec != nil {
		attrs = append(attrs, "artifact_revision", t.revision(), "quantization", t.spec.Quant)
	}
	attrs = append(attrs, "runtime_name", runtimeNames[t.modality], "admission_active", t.active,
		"admission_slots", t.slots, "admission_waiting", t.waiting, "outcome", outcome, "http_status", status)
	if t.upstreamStatus != 0 {
		attrs = append(attrs, "upstream_status", t.upstreamStatus)
	}
	attrs = append(attrs, "total_duration_ms", httpx.Round2(httpx.Milliseconds(time.Since(t.started))), "queue_wait_ms", httpx.Round2(httpx.Milliseconds(t.queueWait)))
	if source != "" {
		attrs = append(attrs, "terminal_source", source)
	}
	if t.prepareMs != nil && t.schemaValidation != "" {
		attrs = append(attrs, "json_schema_requested", true, "json_schema_native_mode", "requested",
			"json_schema_preparation_ms", httpx.Round2(*t.prepareMs), "json_schema_validation", t.schemaValidation)
		if t.schemaSkipReasons != "" {
			attrs = append(attrs, "json_schema_skip_reasons", t.schemaSkipReasons)
		}
	}
	for _, f := range []struct {
		key string
		v   *float64
	}{{"prompt_tokens", t.promptTokens}, {"completion_tokens", t.completionTokens}, {"total_tokens", t.totalTokens},
		{"prompt_duration_ms", t.promptMs}, {"predicted_duration_ms", t.predictedMs}} {
		if f.v != nil {
			attrs = append(attrs, f.key, *f.v)
		}
	}
	if len(t.finishReasons) > 0 {
		reasons := sortedKeys(t.finishReasons)
		attrs = append(attrs, "finish_reasons", strings.Join(reasons, ","))
	}
	t.finishSpan(outcome, status, source)
	level := slog.LevelInfo
	switch outcome {
	case "error":
		level = slog.LevelError
	case "cancelled":
		level = slog.LevelWarn
	}
	ctx := t.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	defer t.span.End()
	t.h.opts.Log.Log(ctx, level, "Inference response settled.", "event", "inference.completed",
		"category", "runtime", "component", "inference", "runtime", t.modality, "request_id", t.requestID,
		slog.Group("attributes", attrs...))
}

// finishSpan records the outcome on the inference span (TS finish).
// noteUsage tells the request's hourly totals what only the inference knows (DESIGN §32).
// The model came from a lease, so the gateway resolved it.
func (t *inference) noteUsage(outcome string, status int) {
	if t.ctx == nil {
		return
	}
	rec, ok := t.ctx.Value(httpx.RecKey{}).(*httpx.Recorder)
	if !ok {
		return
	}
	n := &rec.Usage
	n.Model, n.Trusted, n.Outcome, n.Status, n.Queue = t.modelID, true, outcome, status, t.queueWait
	if t.promptTokens != nil || t.completionTokens != nil {
		n.HasTokens = true
		if t.promptTokens != nil {
			n.In = int64(*t.promptTokens)
		}
		if t.completionTokens != nil {
			n.Out = int64(*t.completionTokens)
		}
	}
}

func (t *inference) finishSpan(outcome string, status int, source string) {
	sp := t.span
	sp.SetAttr("localbase.inference.total.duration_ms", httpx.Milliseconds(time.Since(t.started)))
	sp.SetAttr("localbase.inference.outcome", outcome)
	sp.SetAttr("http.response.status_code", status)
	if t.upstreamStatus != 0 {
		sp.SetAttr("localbase.inference.upstream.status_code", t.upstreamStatus)
	}
	if source != "" {
		sp.SetAttr("localbase.inference.terminal.source", source)
	}
	if t.prepareMs != nil && t.schemaValidation != "" {
		sp.SetAttr("localbase.inference.json_schema.validation", t.schemaValidation)
		if t.schemaSkipReasons != "" {
			sp.SetAttr("localbase.inference.json_schema.skip_reasons", t.schemaSkipReasons)
		}
	}
	for _, f := range []struct {
		key string
		v   *float64
	}{{"gen_ai.usage.input_tokens", t.promptTokens}, {"gen_ai.usage.output_tokens", t.completionTokens},
		{"localbase.inference.usage.total_tokens", t.totalTokens}, {"localbase.inference.backend.prompt.duration_ms", t.promptMs},
		{"localbase.inference.backend.predicted.duration_ms", t.predictedMs}} {
		if f.v != nil {
			sp.SetAttr(f.key, *f.v)
		}
	}
	if len(t.finishReasons) > 0 {
		sp.SetAttr("localbase.inference.finish_reasons", strings.Join(sortedKeys(t.finishReasons), ","))
	}
	if outcome != "completed" {
		sp.SetError("")
	}
}

var runtimeNames = map[string]string{"llm": "llama-server", "stt": "whisper-server", "tts": "tts-server",
	"image": "sd-server", "video": "sd-server"}

// logAdmissionRejection records why a request was not admitted.
func (h *Handler) logAdmissionRejection(requestID, modality, model string, err error) {
	var code, source string
	status := 0
	var ae *memory.AdmissionError
	switch {
	case errors.Is(err, runtime.ErrQueueFull):
		code, source, status = "inference_queue_full", "capacity", 429
	case errors.Is(err, runtime.ErrQueueTimeout):
		code, source, status = "inference_queue_timeout", "timeout", 429
	case errors.Is(err, runtime.ErrUnavailable):
		code, source, status = "service_unavailable", "unavailable", 503
	case errors.As(err, &ae):
		h.opts.Log.Warn("Memory admission rejected the runtime.", "event", "inference.admission-rejected", "category", "runtime",
			"component", "inference", "runtime", modality, "request_id", requestID,
			slog.Group("attributes", "modality", modality, "model_id", model, "reason", ae.Reason,
				"requested_bytes", ae.RequestedBytes, "demand_confidence", ae.Confidence))
		return
	default:
		return
	}
	h.opts.Log.Warn("Inference admission was rejected.", "event", "inference.admission-rejected", "category", "runtime",
		"component", "inference", "runtime", modality, "request_id", requestID,
		slog.Group("attributes", "modality", modality, "error_code", code, "source", source, "http_status", status))
}

// --- relay -------------------------------------------------------------------------

// relayBodyLimit is the most of an upstream answer that is read whole (JSON, an image, an error):
// a 2048x2048 image, the largest real one, is well under it. streamIdleLimit is how long a chat
// stream may go quiet once it has started: none before its first byte, since a long prompt can take
// many minutes to process, and the client can always cancel. Options.RelayBodyLimit and
// Options.StreamIdleLimit stand in for them in tests.
const (
	relayBodyLimit  = 64 << 20
	streamIdleLimit = 5 * time.Minute
)

// bodyLimit is relayBodyLimit, unless Options.RelayBodyLimit says otherwise.
func (h *Handler) bodyLimit() int {
	if n := h.opts.RelayBodyLimit; n > 0 {
		return n
	}
	return relayBodyLimit
}

// idleLimit is streamIdleLimit, unless Options.StreamIdleLimit says otherwise.
func (h *Handler) idleLimit() time.Duration {
	if d := h.opts.StreamIdleLimit; d > 0 {
		return d
	}
	return streamIdleLimit
}

// errStreamIdle ends the read of a stream that went quiet past streamIdleLimit.
var errStreamIdle = errors.New("the stream went quiet")

// idleReader is a stream body that gives up when it goes quiet. Once its first bytes have come,
// limit with nothing more cancels the backend call, and the read ends with errStreamIdle. Read and
// stop are called from one goroutine.
type idleReader struct {
	r      io.Reader
	limit  time.Duration
	cancel context.CancelFunc
	timer  *time.Timer
	quiet  atomic.Bool
}

func (i *idleReader) Read(p []byte) (int, error) {
	n, err := i.r.Read(p)
	if i.quiet.Load() {
		return n, errStreamIdle
	}
	if n > 0 {
		if i.timer == nil {
			i.timer = time.AfterFunc(i.limit, func() { i.quiet.Store(true); i.cancel() })
		} else {
			i.timer.Reset(i.limit)
		}
	}
	return n, err
}

func (i *idleReader) stop() {
	if i.timer != nil {
		i.timer.Stop()
	}
}

// idleText says how long a stream was quiet: in minutes when it is whole minutes.
func idleText(d time.Duration) string {
	switch {
	case d == time.Minute:
		return "1 minute"
	case d > 0 && d%time.Minute == 0:
		return fmt.Sprintf("%d minutes", int(d/time.Minute))
	}
	return d.String()
}

var proxyClient = &http.Client{Transport: &http.Transport{
	Proxy: nil, MaxIdleConnsPerHost: 16, IdleConnTimeout: 90 * time.Second, DisableCompression: true,
}}

// backendGone answers a request whose backend could not be reached or closed the
// connection before its answer was complete. A crash is transient, and the next
// request starts the backend again, so this is the transient-failure answer: 503
// with Retry-After (DESIGN §13.6, item 10), not a 502. A backend that answers
// with something invalid is still an upstream failure.
func backendGone(w http.ResponseWriter, r *http.Request, t *inference, service string) {
	httpx.ServiceUnavailable(w, r, service)
	t.finish("error", 503, "")
}

// relayService names the runtime behind a relayed request in its 503.
func relayService(kind string) string {
	if kind == "image" {
		return "Image"
	}
	return "LLM"
}

// relay posts body to the backend and writes its response: event streams
// event by event, JSON after checking its shape. The request context cancels
// the backend call when the client goes away; the backend stays up (#276).
func (h *Handler) relay(w http.ResponseWriter, r *http.Request, url string, body []byte, modelID string, o inferOpts, t *inference) {
	t.begin(r.Context(), r.Method)
	upCtx, cancelUp := context.WithCancel(r.Context()) // a stream that goes quiet ends the backend call
	defer cancelUp()
	up, _ := http.NewRequestWithContext(upCtx, http.MethodPost, url, bytes.NewReader(body))
	ct := "application/json"
	if o.contentType != "" {
		ct = o.contentType
	}
	up.Header.Set("Content-Type", ct)
	resp, err := h.backendCall(t.ctx, r, up, proxyClient)
	if err != nil {
		if r.Context().Err() != nil {
			w.WriteHeader(499)
			t.finish("cancelled", 499, "request_aborted")
			return
		}
		if o.interrupted != nil && o.interrupted() {
			memoryInterrupted(w, r, t)
			return
		}
		backendGone(w, r, t, relayService(o.kind))
		return
	}
	defer resp.Body.Close()
	t.upstreamStatus = resp.StatusCode
	ok := resp.StatusCode >= 200 && resp.StatusCode < 300
	isSSE := strings.EqualFold(strings.TrimSpace(strings.SplitN(resp.Header.Get("Content-Type"), ";", 2)[0]), "text/event-stream")
	if ok && isSSE && o.kind == "chat" {
		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		if v := resp.Header.Get("Cache-Control"); v != "" {
			w.Header().Set("Cache-Control", v)
		}
		w.WriteHeader(resp.StatusCode)
		stream := &idleReader{r: resp.Body, limit: h.idleLimit(), cancel: cancelUp}
		outcome, source := relaySSE(r.Context(), w, stream, modelID, t, o.interrupted, sseEventLimit)
		stream.stop()
		t.finish(outcome, resp.StatusCode, source)
		return
	}
	bodyLimit := h.bodyLimit()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, int64(bodyLimit)+1))
	if err != nil {
		if r.Context().Err() != nil {
			w.WriteHeader(499)
			t.finish("cancelled", 499, "request_aborted")
			return
		}
		if o.interrupted != nil && o.interrupted() {
			memoryInterrupted(w, r, t)
			return
		}
		backendGone(w, r, t, relayService(o.kind))
		return
	}
	if !ok && o.interrupted != nil && o.interrupted() {
		memoryInterrupted(w, r, t)
		return
	}
	if len(raw) > bodyLimit { // said as it is, not as the malformed JSON a cut answer would be
		httpx.UpstreamFailure(w, r, fmt.Sprintf("The upstream service returned a response larger than %s.", memory.SizeText(bodyLimit)))
		t.finish("error", 502, "response_size_limit")
		return
	}
	if !ok {
		t.finish("error", h.relayUpstreamError(w, r, resp.StatusCode, raw, o.kind), "")
		return
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if dec.Decode(&obj) != nil || obj == nil {
		httpx.UpstreamFailure(w, r, "The upstream service returned malformed JSON.")
		t.finish("error", 502, "response_validation")
		return
	}
	if !validResponse(o.kind, obj) {
		httpx.UpstreamFailure(w, r, "The upstream service returned an invalid response.")
		t.finish("error", 502, "response_validation")
		return
	}
	if o.schema != nil {
		outcome := structuredoutput.Outcome(obj, o.schema)
		t.schemaValidation = outcome
		t.schemaSkipReasons = skipReasons(obj)
		if outcome == "failed" {
			httpx.Error(w, r, 502, "server_error", "structured_output_validation_failed",
				"The backend returned a completed response that did not match the requested JSON Schema.", nil)
			t.finish("error", 502, "response_validation")
			return
		}
	}
	if o.kind == "decision" {
		if u, ok := obj["usage"].(map[string]any); ok {
			in, _ := number(u["input_tokens"])
			out, _ := number(u["output_tokens"])
			t.observe(map[string]any{"usage": map[string]any{"prompt_tokens": in, "completion_tokens": out, "total_tokens": in + out}})
		}
	} else {
		t.observe(obj)
	}
	if o.kind == "chat" {
		if choices, ok := obj["choices"].([]any); ok {
			for _, c := range choices {
				if ch, ok := c.(map[string]any); ok {
					if m, ok := ch["message"].(map[string]any); ok {
						normalizeReasoning(m)
					}
				}
			}
		}
	}
	if _, has := obj["model"]; has {
		obj["model"] = modelID // the public id, not the backend's file path
	}
	if o.kind == "image" {
		annotateImageSeeds(obj, o.imageSeed)
	}
	if o.project != nil {
		if obj = o.project(obj); obj == nil {
			httpx.UpstreamFailure(w, r, "Invalid upstream response item.")
			t.finish("error", resp.StatusCode, "response_validation")
			return
		}
	}
	if st := t.serverTiming(); st != "" {
		w.Header().Set("Server-Timing", st)
	}
	httpx.JSON(w, resp.StatusCode, obj)
	t.finish("completed", resp.StatusCode, "")
}

// backendCall sends the backend request inside a localbase.backend.inference
// client span, carrying its trace context to the backend. Without an
// exporter the caller's own trace context is passed through.
func (h *Handler) backendCall(ctx context.Context, r *http.Request, up *http.Request, client *http.Client) (*http.Response, error) {
	if !h.opts.Otel.Enabled() {
		for _, name := range []string{"Traceparent", "Tracestate"} {
			if v := r.Header.Get(name); v != "" {
				up.Header.Set(name, v)
			}
		}
		return client.Do(up)
	}
	ctx, span := h.opts.Otel.Start(ctx, "localbase.backend.inference", otlp.KindClient,
		"server.address", up.URL.Hostname(), "http.request.method", r.Method)
	defer span.End()
	otlp.Inject(ctx, up.Header)
	resp, err := client.Do(up)
	if err != nil {
		span.RecordException("Error", "The upstream service could not be reached.")
		span.SetError("The upstream service could not be reached.")
		return nil, err
	}
	span.SetAttr("http.response.status_code", resp.StatusCode)
	if resp.StatusCode >= 500 {
		span.SetError("Upstream returned a server error.")
	}
	return resp, nil
}

// normalizeReasoning reports reasoning_content as `reasoning`, the field
// OpenAI-compatible clients read; reasoning_content itself is dropped.
func normalizeReasoning(m map[string]any) {
	rc, present := m["reasoning_content"]
	if !present {
		return
	}
	delete(m, "reasoning_content")
	if _, has := m["reasoning"]; !has && rc != nil {
		m["reasoning"] = rc
	}
}

func skipReasons(obj map[string]any) string {
	set := map[string]bool{}
	choices, _ := obj["choices"].([]any)
	for _, c := range choices {
		ch, _ := c.(map[string]any)
		msg, _ := ch["message"].(map[string]any)
		switch calls, _ := msg["tool_calls"].([]any); {
		case msg["refusal"] != nil:
			set["refusal"] = true
		case len(calls) > 0:
			set["tool_calls"] = true
		case ch["finish_reason"] == "length":
			set["truncation"] = true
		case ch["finish_reason"] == "content_filter":
			set["content_filter"] = true
		case ch["finish_reason"] != "stop":
			set["non_completed"] = true
		}
	}
	keys := sortedKeys(set)
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

func isNum(v any) bool { _, ok := number(v); return ok }

// validResponse checks the shape TS validates with its response schemas.
func validResponse(kind string, obj map[string]any) bool {
	switch kind {
	case "chat":
		if !isString(obj["id"]) || !isString(obj["object"]) || !isNum(obj["created"]) || !isString(obj["model"]) {
			return false
		}
		choices, ok := obj["choices"].([]any)
		if !ok {
			return false
		}
		for _, c := range choices {
			ch, ok := c.(map[string]any)
			if !ok || !isNum(ch["index"]) {
				return false
			}
			if m, ok := ch["message"].(map[string]any); !ok || m["role"] != "assistant" {
				return false
			}
		}
	case "embeddings":
		data, ok := obj["data"].([]any)
		if !ok || !isString(obj["object"]) || !isString(obj["model"]) {
			return false
		}
		for _, d := range data {
			e, ok := d.(map[string]any)
			if !ok || !isString(e["object"]) || !isNum(e["index"]) {
				return false
			}
			if vec, ok := e["embedding"].([]any); !ok || !allNumbers(vec) {
				return false
			}
		}
		u, ok := obj["usage"].(map[string]any)
		return ok && isNum(u["prompt_tokens"]) && isNum(u["total_tokens"])
	case "image":
		// imageGenerationResponseSchema: created, and data items with b64_json.
		data, ok := obj["data"].([]any)
		if !ok || !isNum(obj["created"]) {
			return false
		}
		for _, d := range data {
			m, ok := d.(map[string]any)
			if !ok || !isString(m["b64_json"]) {
				return false
			}
			if rp, has := m["revised_prompt"]; has && !isString(rp) {
				return false
			}
		}
	case "decision":
		if !isString(obj["model"]) {
			return false
		}
		answers, ok := obj["answers"].(map[string]any)
		if !ok {
			return false
		}
		for _, a := range answers {
			ans, ok := a.(map[string]any)
			if !ok {
				return false
			}
			switch ans["type"] {
			case "choice":
				_, probs := ans["probabilities"].(map[string]any)
				if !isString(ans["choice"]) || !probs || !isNum(ans["confidence"]) {
					return false
				}
			case "score":
				_, probs := ans["probabilities"].(map[string]any)
				_, legend := ans["legend"].(map[string]any)
				if !isNum(ans["score"]) || !legend || !probs || !isNum(ans["confidence"]) {
					return false
				}
			case "noul":
				if !isNum(ans["noul"]) {
					return false
				}
			default:
				return false
			}
		}
		u, ok := obj["usage"].(map[string]any)
		return ok && isNum(u["input_tokens"]) && isNum(u["output_tokens"])
	}
	return true
}

func allNumbers(v []any) bool {
	for _, x := range v {
		if !isNum(x) {
			return false
		}
	}
	return true
}

// relayUpstreamError normalizes an OpenAI-shaped backend error. llama-server's
// context overflow becomes OpenAI's context_length_exceeded, and so does an
// input over its physical batch size, which it reports as a 500
// server_error (Go only, DESIGN §13.6 item 7).
func (h *Handler) relayUpstreamError(w http.ResponseWriter, r *http.Request, status int, raw []byte, kind string) int {
	var body struct {
		Error *struct {
			Message any `json:"message"`
			Type    any `json:"type"`
			Param   any `json:"param"`
			Code    any `json:"code"`
		} `json:"error"`
	}
	if status < 400 || json.Unmarshal(raw, &body) != nil || body.Error == nil || !nonEmptyString(body.Error.Message) || !nonEmptyString(body.Error.Type) {
		httpx.UpstreamFailure(w, r, "The upstream service returned an invalid error response.")
		return 502
	}
	e := body.Error
	var param *string
	if p, ok := e.Param.(string); ok {
		param = &p
	}
	code := e.Code
	switch code.(type) {
	case string, float64, nil:
	default:
		code = nil
	}
	typ := e.Type.(string)
	if typ == "exceed_context_size_error" {
		httpx.Error(w, r, 400, "invalid_request_error", "context_length_exceeded", e.Message.(string), httpx.StrPtr("messages"))
		return 400
	}
	if msg := e.Message.(string); typ == "server_error" && batchOverflowRe.MatchString(msg) {
		httpx.Error(w, r, 400, "invalid_request_error", "context_length_exceeded", batchOverflowMessage(msg, kind), httpx.StrPtr(inputParam(kind)))
		return 400
	}
	httpx.JSON(w, status, map[string]any{"error": httpx.APIError{Message: e.Message.(string), Type: typ, Param: param, Code: code}})
	return status
}

// --- SSE -----------------------------------------------------------------------------

const upstreamInvalidStream = `data: {"error":{"message":"The upstream service returned an invalid event stream.","type":"server_error","param":null,"code":"upstream_error"}}` + "\n\n"

func upstreamErrorEvent(message string) string {
	b, _ := json.Marshal(map[string]any{"error": httpx.APIError{Message: message, Type: "server_error", Code: "upstream_error"}})
	return "data: " + string(b) + "\n\n"
}

// sseEventLimit is the most one line or event of an upstream stream may hold in memory. Nothing else
// in a stream is kept, so this is all a streaming client's request can cost, however long it runs.
const sseEventLimit = 16 << 20

var errSSEEventTooLong = errors.New("line over the limit")

// readSSELine is ReadString('\n') that gives up past limit bytes.
func readSSELine(rd *bufio.Reader, limit int) (string, error) {
	var long []byte
	for {
		part, err := rd.ReadSlice('\n')
		if len(long)+len(part) > limit {
			return "", errSSEEventTooLong
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return string(long) + string(part), err
		}
		long = append(long, part...)
	}
}

// relaySSE forwards a chat stream event by event, flushing each one. Data
// events get the public model id and `reasoning` normalization; an error
// event ends the stream; unparseable data ends it with upstream_error.
// Returns the inference outcome and terminal source.
func relaySSE(ctx context.Context, w http.ResponseWriter, body io.Reader, modelID string, t *inference, interrupted func() bool, eventLimit int) (string, string) {
	flusher, _ := w.(http.Flusher)
	rd := bufio.NewReaderSize(body, 64<<10)
	var event []string
	sawDone := false
	write := func(s string) bool {
		if _, err := io.WriteString(w, s); err != nil {
			return false
		}
		if flusher != nil {
			flusher.Flush()
		}
		return true
	}
	// emit returns (continue, outcome, source).
	emit := func() (bool, string, string) {
		if len(event) == 0 {
			return true, "", ""
		}
		var out strings.Builder
		for _, line := range event {
			data, isData := strings.CutPrefix(line, "data:")
			if !isData {
				out.WriteString(line + "\n")
				continue
			}
			data = strings.TrimPrefix(data, " ")
			if data == "[DONE]" {
				sawDone = true
				out.WriteString("data: [DONE]\n")
				continue
			}
			dec := json.NewDecoder(strings.NewReader(data))
			dec.UseNumber()
			var obj map[string]any
			if dec.Decode(&obj) != nil || obj == nil {
				write(upstreamInvalidStream)
				return false, "error", "response_validation"
			}
			if _, isErr := obj["error"]; isErr {
				write("data: " + data + "\n\n")
				return false, "error", "upstream_error_event"
			}
			t.observe(obj)
			if choices, ok := obj["choices"].([]any); ok {
				for _, c := range choices {
					if ch, ok := c.(map[string]any); ok {
						if d, ok := ch["delta"].(map[string]any); ok {
							normalizeReasoning(d)
						}
					}
				}
			}
			if _, has := obj["model"]; has {
				obj["model"] = modelID
			}
			b, _ := json.Marshal(obj)
			out.WriteString("data: " + string(b) + "\n")
		}
		event = event[:0]
		out.WriteString("\n")
		if !write(out.String()) {
			return false, "cancelled", "response_cancelled"
		}
		return true, "", ""
	}
	eventBytes := 0
	for {
		line, err := readSSELine(rd, eventLimit)
		eventBytes += len(line)
		if errors.Is(err, errSSEEventTooLong) || eventBytes > eventLimit {
			write(upstreamErrorEvent(fmt.Sprintf("The upstream sent an event over the %d MiB limit.", eventLimit>>20)))
			return "error", "response_event_limit"
		}
		if len(line) > 0 {
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" && strings.HasSuffix(line, "\n") {
				eventBytes = 0
				if more, outcome, source := emit(); !more {
					return outcome, source
				}
			} else if strings.HasSuffix(line, "\n") {
				event = append(event, trimmed)
			} else {
				event = append(event, trimmed) // partial final line
			}
		}
		if err != nil {
			if ctx.Err() != nil {
				return "cancelled", "request_aborted"
			}
			if interrupted != nil && interrupted() {
				write(memoryEmergencyEvent)
				return "error", "memory_emergency"
			}
			if errors.Is(err, errStreamIdle) {
				limit := streamIdleLimit // the stream's own, when it has one
				if s, ok := body.(*idleReader); ok {
					limit = s.limit
				}
				write(upstreamErrorEvent(fmt.Sprintf("The model stopped sending output for %s.", idleText(limit))))
				return "error", "response_idle"
			}
			if err != io.EOF {
				write(upstreamErrorEvent("The upstream stream failed."))
				return "error", "response_stream_error"
			}
			if len(event) > 0 {
				write(upstreamErrorEvent("The upstream stream ended mid-event."))
				return "error", "response_stream_error"
			}
			if !sawDone {
				write(upstreamInvalidStream)
				return "error", "response_validation"
			}
			return "completed", ""
		}
	}
}

// memoryEmergencyEvent ends a stream whose runtime was stopped because memory
// turned critical: the service is unavailable, and the client may retry.
const memoryEmergencyEvent = `data: {"error":{"message":"Inference service is currently restarting or unavailable. Please try again shortly.","type":"api_error","param":null,"code":"service_unavailable"}}` + "\n\n"

// memoryInterrupted answers a request whose runtime was stopped because
// memory turned critical: 503 with Retry-After, not a truncated response
// (a Go difference: TS answers 502 upstream_error, DESIGN §13.6).
func memoryInterrupted(w http.ResponseWriter, r *http.Request, t *inference) {
	httpx.RuntimeError(w, r, runtime.ErrMemoryEmergency, "", "Inference")
	t.finish("error", 503, "memory_emergency")
}

// llama-server's error for an input over the physical batch size (-b/-ub):
// "input (27634 tokens) is too large to process. increase the physical
// batch size (current batch size: 8192)".
var (
	batchOverflowRe = regexp.MustCompile(`(?i)is too large to process\b.*\bbatch size`)
	batchInputRe    = regexp.MustCompile(`input \((\d+) tokens\)`)
	batchLimitRe    = regexp.MustCompile(`batch size: (\d+)`)
)

// batchOverflowMessage states the limit in product words.
func batchOverflowMessage(msg, kind string) string {
	model := map[string]string{"decision": "this decision model", "embeddings": "this embedding model"}[kind]
	if model == "" {
		model = "this model"
	}
	in, lim := batchInputRe.FindStringSubmatch(msg), batchLimitRe.FindStringSubmatch(msg)
	if in == nil || lim == nil {
		return "The input is larger than " + model + " accepts at once. Shorten it and try again."
	}
	return fmt.Sprintf("The input is about %s tokens, but %s accepts up to %s.", groupDigits(in[1]), model, groupDigits(lim[1]))
}

// inputParam is the request field that carries the input.
func inputParam(kind string) string {
	switch kind {
	case "decision":
		return "state"
	case "embeddings":
		return "input"
	}
	return "messages"
}

// groupDigits writes 27634 as 27,634.
func groupDigits(n string) string {
	for i := len(n) - 3; i > 0; i -= 3 {
		n = n[:i] + "," + n[i:]
	}
	return n
}
