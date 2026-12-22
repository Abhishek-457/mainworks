package main

import (
	"strings"
	"testing"
)

func TestLeadOutput(t *testing.T) {
	for _, v := range []string{"[]", "null", `[{"stage":"live"}]`, `[{"title":"x","criteria":"y"}]{}`} {
		if _, err := readBriefs(strings.NewReader(v)); err == nil {
			t.Fatal(v)
		}
	}
	if _, err := readBriefs(strings.NewReader(`[{"title":"x","criteria":"y"}]`)); err != nil {
		t.Fatal(err)
	}
}
