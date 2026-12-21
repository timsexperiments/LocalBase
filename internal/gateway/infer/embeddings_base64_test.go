package infer

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"testing"
)

func decodeUpstream(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader([]byte(s)))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		t.Fatal(err)
	}
	return obj
}

// base64 is each vector as float32 little-endian, the rest of the answer kept.
func TestBase64EmbeddingsAreFloat32LittleEndian(t *testing.T) {
	obj := decodeUpstream(t, `{"object":"list","model":"m","data":[
		{"object":"embedding","index":0,"embedding":[0.5,-1,0,3.4028234663852886e38]},
		{"object":"embedding","index":1,"embedding":[]}],"usage":{"prompt_tokens":2,"total_tokens":2}}`)
	out := base64Embeddings(obj)
	if out == nil {
		t.Fatal("refused a valid answer")
	}
	data := out["data"].([]any)
	want := []float32{0.5, -1, 0, math.MaxFloat32}
	raw, err := base64.StdEncoding.DecodeString(data[0].(map[string]any)["embedding"].(string))
	if err != nil || len(raw) != 4*len(want) {
		t.Fatalf("%d bytes, %v", len(raw), err)
	}
	for i, w := range want {
		if got := math.Float32frombits(binary.LittleEndian.Uint32(raw[4*i:])); got != w {
			t.Errorf("[%d] = %v, want %v", i, got, w)
		}
	}
	// Effect's Buffer.writeFloatLE(0.5) etc., base64'd.
	if got := data[0].(map[string]any)["embedding"]; got != "AAAAPwAAgL8AAAAA//9/fw==" {
		t.Errorf("encoding %q", got)
	}
	if got := data[1].(map[string]any)["embedding"]; got != "" {
		t.Errorf("an empty vector is %q", got)
	}
	if out["usage"].(map[string]any)["total_tokens"] != json.Number("2") || out["model"] != "m" {
		t.Errorf("the rest changed: %v", out)
	}
}

// A value float32 rounds to infinity is an invalid upstream item, as in Effect's Math.fround check.
func TestBase64EmbeddingsRefuseWhatFloat32CannotHold(t *testing.T) {
	for _, s := range []string{
		`{"data":[{"embedding":[1e39]}]}`,
		`{"data":[{"embedding":[-3.4028235677973366e38]}]}`, // the rounding tie, up to -Inf
		`{"data":[{"embedding":["1"]}]}`,
		`{"data":[{"embedding":"AAAA"}]}`,
		`{"data":[1]}`,
		`{"data":{}}`,
	} {
		if base64Embeddings(decodeUpstream(t, s)) != nil {
			t.Errorf("%s was encoded", s)
		}
	}
	// Just under the tie rounds to MaxFloat32.
	if base64Embeddings(decodeUpstream(t, `{"data":[{"embedding":[3.4028235677973362e38]}]}`)) == nil {
		t.Error("a value that rounds to MaxFloat32 was refused")
	}
}

func TestEmbeddingsEncodingFormat(t *testing.T) {
	for v, ok := range map[any]bool{"float": true, "base64": true, "int8": false, nil: false, 1: false} {
		c := validateEmbeddings(map[string]any{"model": "m", "input": "x", "encoding_format": v})
		if c.ok() != ok {
			t.Errorf("encoding_format %v: ok %v", v, c.ok())
		}
		if !ok && (len(c.issues) != 1 || c.issues[0].path != "encoding_format" || c.issues[0].msg != `Invalid input: expected "float" or "base64"`) {
			t.Errorf("encoding_format %v: %+v", v, c.issues)
		}
	}
}
