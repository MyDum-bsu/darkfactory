package book

const (
	// ProfileQuick is a fast single-pass profile (gemini-4-neon medium/high + L1,
	// optional L2 skipped only for trivial docs/config fixes on non-published runs).
	ProfileQuick = "quick"
	// ProfileFeature is the default profile: Plan -> Implement (interactive agy -i
	// + persist_arm, gemini-4-neon high/xhigh) -> Rootless L1 -> Blind Cross-Family
	// L2 (gpt-6.3-astra medium, max 2 repair rounds) -> Release Gate.
	ProfileFeature = "feature"
	// ProfileHardened is the high-assurance profile: Plan -> Implement (xhigh) ->
	// Rootless L1 + Security/PII Gate -> Strict Blind Cross-Family L2 (max 3 repair
	// rounds) -> Mandatory Owner Confirmation before Push/Deploy.
	ProfileHardened = "hardened"
	// ProfileResearch is the long-horizon exploration profile (xhigh, higher
	// wave/wall budget, artifact/report deliverables + reproducibility check +
	// blind methodology audit).
	ProfileResearch = "research"
)

// ProfileSpec declaratively describes execution, review, rework, wave budget,
// and release gates for one df3 execution profile.
type ProfileSpec struct {
	Name                             string
	SkipPlan                         bool
	L2OptionalForTrivial             bool
	RequireOwnerConfirmBeforeRelease bool
	StrictScope                      bool
	StrictSecurityGate               bool
	RequireDeliverables              bool
	PreferredWorker                  string
	PreferredCritic                  string
	WorkerEffort                     string
	CriticEffort                     string
	MaxRework                        int
	AgyMode                          string
	WaveTimeoutSeconds               int
	MaxWaves                         int
	WallBudgetSeconds                int
	MaxContinuations                 int
}

var profileRegistry = map[string]ProfileSpec{
	ProfileQuick: {
		Name:                 ProfileQuick,
		SkipPlan:             true,
		L2OptionalForTrivial: true,
		StrictSecurityGate:   true,
		PreferredWorker:      "agy/gemini-4-neon",
		PreferredCritic:      "codex/gpt-6.3-astra",
		WorkerEffort:         "medium",
		CriticEffort:         "medium",
		MaxRework:            1,
		AgyMode:              "interactive_persist",
		WaveTimeoutSeconds:   1800,
		MaxWaves:             4,
		WallBudgetSeconds:    3600,
		MaxContinuations:     4,
	},
	ProfileFeature: {
		Name:               ProfileFeature,
		StrictSecurityGate: true,
		PreferredWorker:    "agy/gemini-4-neon",
		PreferredCritic:    "codex/gpt-6.3-astra",
		WorkerEffort:       "high",
		CriticEffort:       "medium",
		MaxRework:          2,
		AgyMode:            "interactive_persist",
		WaveTimeoutSeconds: 3600,
		MaxWaves:           10,
		WallBudgetSeconds:  14400,
		MaxContinuations:   5,
	},
	ProfileHardened: {
		Name:                             ProfileHardened,
		RequireOwnerConfirmBeforeRelease: true,
		StrictScope:                      true,
		StrictSecurityGate:               true,
		PreferredWorker:                  "agy/gemini-4-neon",
		PreferredCritic:                  "codex/gpt-6.3-astra",
		WorkerEffort:                     "persistent",
		CriticEffort:                     "high",
		MaxRework:                        3,
		AgyMode:                          "interactive_persist",
		WaveTimeoutSeconds:               3600,
		MaxWaves:                         12,
		WallBudgetSeconds:                18000,
		MaxContinuations:                 6,
	},
	ProfileResearch: {
		Name:                ProfileResearch,
		StrictSecurityGate:  true,
		RequireDeliverables: true,
		PreferredWorker:     "agy/gemini-4-neon",
		PreferredCritic:     "codex/gpt-6.3-astra",
		WorkerEffort:        "persistent",
		CriticEffort:        "high",
		MaxRework:           3,
		AgyMode:             "interactive_persist",
		WaveTimeoutSeconds:  3600,
		MaxWaves:            16,
		WallBudgetSeconds:   28800,
		MaxContinuations:    8,
	},
}

// AllProfiles returns the ordered list of supported execution profiles.
func AllProfiles() []string {
	return []string{ProfileQuick, ProfileFeature, ProfileHardened, ProfileResearch}
}

// ValidProfile reports whether name is an exact supported profile ID.
func ValidProfile(name string) bool {
	_, ok := profileRegistry[name]
	return ok
}

// EffectiveProfile maps empty (legacy Book records) to ProfileFeature and
// rejects unknown profile names by returning empty string.
func EffectiveProfile(name string) string {
	if name == "" {
		return ProfileFeature
	}
	if ValidProfile(name) {
		return name
	}
	return ""
}

// NormalizeProfile defaults empty input to ProfileFeature and fails closed
// with ErrDenied on any unknown profile name.
func NormalizeProfile(name string) (string, error) {
	if name == "" {
		return ProfileFeature, nil
	}
	if !ValidProfile(name) {
		return "", ErrDenied
	}
	return name, nil
}

// ResolveProfile resolves an intake profile against an optional per-project
// DefaultProfile, falling back to ProfileFeature only when both are empty.
// Any unknown requested or project-default profile fails closed with ErrDenied.
func ResolveProfile(requested, projectDefault string) (string, error) {
	if requested != "" {
		if !ValidProfile(requested) {
			return "", ErrDenied
		}
		return requested, nil
	}
	if projectDefault != "" {
		if !ValidProfile(projectDefault) {
			return "", ErrDenied
		}
		return projectDefault, nil
	}
	return ProfileFeature, nil
}

// LookupProfile returns the declarative specification for name (with empty
// mapping to ProfileFeature for backward compatibility with existing Books).
func LookupProfile(name string) (ProfileSpec, bool) {
	eff := EffectiveProfile(name)
	if eff == "" {
		return ProfileSpec{}, false
	}
	spec, ok := profileRegistry[eff]
	return spec, ok
}
