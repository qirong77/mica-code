# Automation

Automation is a small, local library of reusable prompts. The entry lives at the top of the
desktop session sidebar so frequent workflows are available before the fixed navigation.

## Interaction

- create an automation with a name and a prompt;
- enable or pause it without deleting it;
- run it once in the currently open, persisted Mica session;
- edit or delete it, with a short local run history.

The first version deliberately has no hidden timer or background process. A run is an explicit
user action and is sent through the normal Mica session queue, so the existing session lease,
model selection, tools and notifications remain the source of truth. Data is stored in the
plugin's own `plugin-data/automation/data.json` through the shared plugin data API.
