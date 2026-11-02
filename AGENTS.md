# Daemon

Daemon is a Zeron fork (`crates/`) with a rebuilt Factory Droid (`droid/`); harness mode brings Droid's features into Daemon's UI. Terms (mission, workstream, Software Factory, automation, Droid's daemon) are fixed in `GLOSSARY.md`.

## Droid is the spec

Whenever Daemon shows or drives a Droid feature (missions, workstreams, automations, rosters, prompts, statuses, actions), Factory's code in `droid/` is the spec for its behaviour: which states exist, how they group, what an action does and guards against, what it asks to confirm, what text it shows. Daemon supplies the look, from its own components; Droid supplies the behaviour.

For each behaviour you write:

1. Find Factory's implementation first: grep `droid/src` for the feature (components, `services/`, hooks, `i18n/locales/en`) and read the code that decides it.
2. Mirror it exactly: same states and groupings, same guards, same confirmations, same wording.
3. When Droid has no answer, or you want something Droid doesn't do (an extra state, a missing action, a different rule), stop and ask the user, showing the Droid code you read. Build it only on their yes.
4. Name the Factory source in the code comment or commit message (for example "grouped as `droidState.ts` groups droids").

Done when every behaviour choice traces to a line of Droid code or to the user's explicit decision.
