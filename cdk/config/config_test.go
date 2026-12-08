package config_test

import (
	"os"
	"strings"
	"testing"

	"github.com/truvity/grun/cdk/config"
)

func TestValidate(t *testing.T) {
	example, err := os.ReadFile("example.yaml")
	if err != nil {
		t.Fatal(err)
	}
	with := func(old, repl string) []byte {
		s := string(example)
		if !strings.Contains(s, old) {
			t.Fatalf("fixture lacks %q", old)
		}
		return []byte(strings.Replace(s, old, repl, 1))
	}
	tests := []struct {
		name string
		doc  []byte
		want string // substring of the error, "" for valid
	}{
		{"the example config", example, ""},
		{"JSON", []byte(`{"env":"x"}`), "/: "},
		{"unknown top-level key", append(append([]byte{}, example...), "\nnoSuchKey: 1\n"...), "/: additional properties 'noSuchKey'"},
		{"unknown nested key", with("  vpcId: vpc-0example0000000000", "  noSuchKey: 1\n  vpcId: vpc-0example0000000000"), "/network: additional properties 'noSuchKey'"},
		{"wrong type", with("region: eu-central-1", "region: 12"), "/region"},
		{"pattern", with("env: example ", "env: Not_Valid "), "/env"},
		{"missing required key", with("region: eu-central-1\n", ""), "/: "},
		{"an org-wide allow row", with("      - repository: acme/app\n", "      - repository: acme/*\n        workflows: [Release]\n        refs: [\"v*\"]\n"), ""},
		{"an org-wide allow row with refs only", with("      - repository: acme/app\n", "      - repository: acme/*\n        refs: [\"v*\"]\n"), ""},
		{"an org-wide allow row that narrows nothing", with("      - repository: acme/app\n", "      - repository: acme/*\n"), "/orgs/0/allow/0"},
		{"an allow row with the digit class", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v[0-9]*\"]\n        refsExclude: [\"v[0-9]*-*\"]\n"), ""},
		{"an allow row with a range that spans /", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v[.-9]*\"]\n"), "/orgs/0/allow/0/refs/0"},
		{"an allow row with a backwards range", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v[9-0]*\"]\n"), "/orgs/0/allow/0/refs/0"},
		{"an allow row with a ranged class", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v[a-f0-9]*\"]\n"), ""},
		{"an allow row with an unclosed class", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v[0-9*\"]\n"), "/orgs/0/allow/0/refs/0"},
		{"an allow row for tags only", with("      - repository: acme/app\n", "      - repository: acme/app\n        refs: [\"v*\"]\n        refTypes: [tag]\n"), ""},
		{"an allow row with an unknown ref type", with("      - repository: acme/app\n", "      - repository: acme/app\n        refTypes: [release]\n"), "/orgs/0/allow/0/refTypes/0"},
		{"an allow row with no ref type listed", with("      - repository: acme/app\n", "      - repository: acme/app\n        refTypes: []\n"), "/orgs/0/allow/0/refTypes"},
		{"a partial wildcard in a repository name", with("      - repository: acme/app\n", "      - repository: acme/app*\n        refs: [\"v*\"]\n"), "/orgs/0/allow/0/repository"},
		{"a cap for one organisation", with("    warm: true\n    # The webhook", "    warm: true\n    maxConcurrentTasks: 5\n    # The webhook"), ""},
		{"a zero cap for one organisation", with("    warm: true\n    # The webhook", "    warm: true\n    maxConcurrentTasks: 0\n    # The webhook"), "/orgs/0/maxConcurrentTasks"},
		{"not a document", []byte("a: [1\n"), "not YAML or JSON"},
		{"not an object", []byte("- 1\n"), "/: "},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := config.Validate(tc.doc)
			switch {
			case tc.want == "" && err != nil:
				t.Fatalf("want valid, got: %v", err)
			case tc.want != "" && err == nil:
				t.Fatalf("want an error containing %q, got none", tc.want)
			case tc.want != "" && !strings.Contains(err.Error(), tc.want):
				t.Fatalf("want an error containing %q, got: %v", tc.want, err)
			}
		})
	}
}

func TestMissingRequiredNamesTheKey(t *testing.T) {
	err := config.Validate([]byte("env: example\n"))
	if err == nil || !strings.Contains(err.Error(), "region") {
		t.Fatalf("want the missing key named, got: %v", err)
	}
}

func TestSchemaIsEmbedded(t *testing.T) {
	if s := config.Schema(); !strings.Contains(string(s), `"$id": "grun-config"`) {
		t.Fatal("schema.json is not embedded")
	}
}

func TestGlobProblem(t *testing.T) {
	for _, ok := range []string{"v[0-9]*", "sdk-*/v[0-9]*", "[a-f0-9][._]x", "[A-Z]", "main", "release/**", "*"} {
		if p := config.GlobProblem(ok); p != "" {
			t.Errorf("%q should be well formed: %s", ok, p)
		}
	}

	for _, bad := range []string{"v[0-9", "v[]", "v[^0-9]*", "v[!a]", "v[9-0]*", "v[a/b]", "v[0-9-]", "v[-]", "v[*]", "v[.-9]*", "v[.-_]*", "v[+-9]", "v[0-z]", "v[a-Z]"} {
		if config.GlobProblem(bad) == "" {
			t.Errorf("%q should be refused", bad)
		}
	}
}
