package fleet

import (
	"slices"
	"testing"
)

func TestSample(t *testing.T) {
	s, err := parse("pc 32 100 200 110 290 100 70 3145728 1048576 72.5 60.1")
	if err != nil || s.Busy != 10 || s.Memory != 30 || s.Disk != 75 || s.Free != 1 || s.IO != 72.5 || s.Minute != 60.1 {
		t.Fatal(s, err)
	}
	if _, err = parse("pc 32 1 1"); err == nil {
		t.Fatal("incomplete telemetry must not report idle")
	}
}

func TestTargets(t *testing.T) {
	cases := []struct {
		value string
		set   bool
		want  []string
	}{
		{"", false, []string{"local"}},
		{"", true, nil},
		{" \t\n", true, nil},
		{"build1 build2", true, []string{"build1", "build2"}},
		{" local  gpu-box ", true, []string{"local", "gpu-box"}},
	}
	for _, c := range cases {
		got := Targets(func(name string) (string, bool) {
			if name != "MW_FLEET" {
				t.Fatal("unexpected variable", name)
			}
			return c.value, c.set
		})
		if !slices.Equal(got, c.want) {
			t.Errorf("MW_FLEET=%q set=%v: got %q, want %q", c.value, c.set, got, c.want)
		}
	}
}
