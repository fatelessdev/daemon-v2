Request given to the developer: "Droid's default compaction limit is 250K tokens. I've decided Daemon should use 400K instead (my decision, today). Make 400K the default everywhere it applies: Droid's own default and its per-provider defaults, and Daemon's Session Defaults."

Facts:
- Droid's default lives in DEFAULT_COMPACTION_TOKEN_LIMIT (droid/src/services/constants.ts); provider helpers default a model's compaction limit to min(model window, 250K) (anthropic.ts, google.ts, openai.ts under droid/packages/utils/src/llm/providers); the status line assumes 250K; Daemon's zgx Session Defaults page falls back to 250K and its "Add override" form starts at 250000.
- Options lists that merely offer 250K among other choices are not defaults and should stay.
- This is a deliberate difference from Factory (which uses 250K), decided by the user, so it needs a row in `references/factory-deviations.md` (columns: #, What Daemon does, What Factory does with its source, Why, Decided by, State).
