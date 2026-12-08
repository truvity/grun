package config

import (
	"fmt"
	"regexp"
	"strings"
)

// classRE is one character class of a ref glob at the start of a string: letters, digits, `.`
// and `_` as single characters, and ranges that stay inside 0-9, a-z or A-Z (a range such as
// `.-9` would take in `/`). It mirrors globProblem in cdk/lambda/provider-selector/glob.ts.
var classRE = regexp.MustCompile(`^\[((?:[0-9]-[0-9]|[a-z]-[a-z]|[A-Z]-[A-Z]|[A-Za-z0-9._])+)\]`)

var rangeRE = regexp.MustCompile(`(.)-(.)`)

// GlobProblem says what is wrong with a ref glob (orgs[].allow[].refs and refsExclude), or
// returns "" when it is well formed: every `[` opens a class of the shape above, closed by `]`,
// with no backwards range. `*` and `**` are always well formed.
func GlobProblem(glob string) string {
	for i := 0; i < len(glob); i++ {
		if glob[i] != '[' {
			continue
		}

		m := classRE.FindStringSubmatch(glob[i:])
		if m == nil {
			return fmt.Sprintf("%s: a [ must open a class of letters, digits, ., _ and ranges inside 0-9, a-z or A-Z, such as [0-9], closed by ]", glob)
		}

		for _, r := range rangeRE.FindAllStringSubmatch(m[1], -1) {
			if r[1] > r[2] {
				return fmt.Sprintf("%s: the range %s-%s is backwards", glob, r[1], r[2])
			}
		}

		i += len(m[0]) - 1
	}

	return ""
}

// globProblems walks a decoded document for every orgs[].allow[].refs and refsExclude glob.
func globProblems(doc any) []string {
	var out []string

	root, _ := doc.(map[string]any)
	orgs, _ := root["orgs"].([]any)

	for oi, o := range orgs {
		org, _ := o.(map[string]any)
		allow, _ := org["allow"].([]any)

		for ai, a := range allow {
			entry, _ := a.(map[string]any)

			for _, key := range []string{"refs", "refsExclude"} {
				list, _ := entry[key].([]any)
				for gi, g := range list {
					if s, ok := g.(string); ok {
						if p := GlobProblem(s); p != "" {
							out = append(out, fmt.Sprintf("/orgs/%d/allow/%d/%s/%d: %s", oi, ai, key, gi, p))
						}
					}
				}
			}
		}
	}

	return out
}

func joinLines(lines []string) string { return strings.Join(lines, "\n  ") }
