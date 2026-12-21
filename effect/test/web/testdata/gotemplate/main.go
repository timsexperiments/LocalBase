// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

// Command gotemplate writes what Go's html/template renders for each case in a JSON file, so the
// Effect build's template engine can be compared with it:
//
//	go run ./effect/test/web/testdata/gotemplate effect/test/web/testdata/template-cases.json > effect/test/web/testdata/template-go.json
//
// A case's data may hold typed content as {"$html": "..."} (also $js, $url, $attr, $css, $jsstr,
// $srcset); whole numbers are ints. Files named {"repo": "layout.html"} are read from
// internal/web/templates, with stand-in functions (stubFuncs) in place of the UI's own.
package main

import (
	"encoding/json"
	"fmt"
	"html/template"
	"os"
	"path/filepath"
	"strings"
)

type file struct {
	Name string `json:"name"`
	Text string `json:"text"`
	Repo string `json:"repo"`
}

type tcase struct {
	Name  string `json:"name"`
	Files []file `json:"files"`
	Exec  string `json:"exec"`
	Data  any    `json:"data"`
}

type result struct {
	Name  string `json:"name"`
	Out   string `json:"out"`
	Error bool   `json:"error"`
}

func convert(v any) any {
	switch x := v.(type) {
	case map[string]any:
		if len(x) == 1 {
			for k, s := range x {
				str, _ := s.(string)
				switch k {
				case "$html":
					return template.HTML(str)
				case "$js":
					return template.JS(str)
				case "$url":
					return template.URL(str)
				case "$attr":
					return template.HTMLAttr(str)
				case "$css":
					return template.CSS(str)
				case "$jsstr":
					return template.JSStr(str)
				case "$srcset":
					return template.Srcset(str)
				}
			}
		}
		out := map[string]any{}
		for k, e := range x {
			out[k] = convert(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = convert(e)
		}
		return out
	case float64:
		if x == float64(int64(x)) {
			return int(x)
		}
		return x
	}
	return v
}

type seg struct {
	X, Y, W, H int
	Kind       string
}

func stubFuncs() template.FuncMap {
	return template.FuncMap{
		"gaugeSegments": func(other, models, capacity int64) []seg { return []seg{{1, 2, 3, 4, "free"}} },
		"themeColor":    func(scheme string) string { return "#" + scheme },
		"asset":         func(name string) string { return "/app/assets/" + name + "?v=0" },
		"gb":            func(b int64) string { return fmt.Sprintf("%d GB", b) },
		"size":          func(b int64) string { return fmt.Sprintf("%d B", b) },
		"capability":    func(id string) string { return "cap " + id },
		"num":           func(n int) string { return fmt.Sprint(n) },
		"gib":           func(b int64) string { return fmt.Sprintf("%d GiB", b) },
		"seconds":       func(ms int64) float64 { return float64(ms) / 1000 },
		"list":          func(v ...string) []string { return v },
		"dict": func(kv ...any) map[string]any {
			m := map[string]any{}
			for i := 0; i+1 < len(kv); i += 2 {
				m[kv[i].(string)] = kv[i+1]
			}
			return m
		},
		"section":    func(page string) string { return "more" },
		"lower":      strings.ToLower,
		"canAdmin":   func(p any) bool { return false },
		"initial":    func(name string) string { return "A" },
		"firstWords": func(text string) string { return text },
		"studioName": func(tool string) string { return "Tool " + tool },
		"uses":       func(b int64) string { return "uses" },
		"mayDetail":  func(text string) string { return "detail" },
		"aboutGib":   func(b int64) string { return "about" },
		"pct":        func(part, whole int64) string { return "50" },
	}
}

func main() {
	b, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	var cases []tcase
	if err := json.Unmarshal(b, &cases); err != nil {
		panic(err)
	}
	repo := filepath.Join(filepath.Dir(os.Args[1]), "../../../../internal/web/templates")
	var out []result
	for _, c := range cases {
		t := template.New("").Funcs(stubFuncs())
		var perr error
		for _, f := range c.Files {
			text, name := f.Text, f.Name
			if f.Repo != "" {
				rb, err := os.ReadFile(filepath.Join(repo, f.Repo))
				if err != nil {
					panic(err)
				}
				text, name = string(rb), f.Repo
			}
			if _, perr = t.New(name).Parse(text); perr != nil {
				break
			}
		}
		if perr != nil {
			out = append(out, result{Name: c.Name, Out: perr.Error(), Error: true})
			continue
		}
		var sb strings.Builder
		if err := t.ExecuteTemplate(&sb, c.Exec, convert(c.Data)); err != nil {
			out = append(out, result{Name: c.Name, Out: err.Error(), Error: true})
			continue
		}
		out = append(out, result{Name: c.Name, Out: sb.String()})
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	enc.Encode(out)
}
