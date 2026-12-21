// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

// Command gomultipart writes what internal/gateway/httpx.ReadMultipart (copied here, as testdata is
// outside the module's packages) reads from each [content type, body] case in a JSON file:
//
//	go run ./effect/test/gateway/httpx/testdata/gomultipart effect/test/gateway/httpx/testdata/multipart-cases.json

package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"os"
	"strings"
)

type FormPart struct {
	Value    string `json:"value"`
	File     string `json:"file"`
	Filename string `json:"filename"`
	CType    string `json:"ctype"`
	IsFile   bool   `json:"isFile"`
}

func fileTypeOf(name string) string {
	i := strings.LastIndex(name, ".")
	if i <= 0 || i == len(name)-1 {
		return ""
	}
	switch ext := strings.ToLower(name[i+1:]); ext {
	case "png":
		return "image/png"
	case "jpg", "jpeg", "jpe":
		return "image/jpeg"
	default:
		return mime.TypeByExtension("." + ext)
	}
}

func read(ct string, body []byte) (map[string][]FormPart, error) {
	mt, params, err := mime.ParseMediaType(ct)
	if err != nil || mt != "multipart/form-data" || params["boundary"] == "" {
		return nil, errors.New("not multipart")
	}
	mr := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	out := map[string][]FormPart{}
	for parts := 0; ; parts++ {
		p, err := mr.NextPart()
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		if parts == 1000 {
			return nil, errors.New("too many parts")
		}
		data, err := io.ReadAll(p)
		if err != nil {
			return nil, err
		}
		name := p.FormName()
		part := FormPart{Value: string(data)}
		if _, dp, err := mime.ParseMediaType(p.Header.Get("Content-Disposition")); err == nil {
			if fn, ok := dp["filename"]; ok {
				part = FormPart{File: base64.StdEncoding.EncodeToString(data), Filename: fn, CType: fileTypeOf(fn), IsFile: true}
			}
		}
		out[name] = append(out[name], part)
	}
}

func main() {
	var cases [][2]string
	b, _ := os.ReadFile(os.Args[1])
	if err := json.Unmarshal(b, &cases); err != nil {
		panic(err)
	}
	var results []any
	for _, c := range cases {
		form, err := read(c[0], []byte(c[1]))
		if err != nil {
			results = append(results, map[string]any{"error": true})
			continue
		}
		results = append(results, map[string]any{"form": form})
	}
	o, _ := json.MarshalIndent(results, "", " ")
	fmt.Println(string(o))
}
