<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### Fixed

- **Stopping containers is asked like a deletion.** The question before stopping one
  container or a selection now has a red button, and — once the UI library update that lets
  dialogs answer to Return is in — Return there cancels instead of stopping. Nothing is lost
  by a stop, but what the containers serve is gone until they start again.
- **Escape in "Add Client" no longer throws away what was typed.** It left the wizard even
  from inside a field and without a question. Now Escape, Cancel and the sidebar ask first
  once anything has been entered, as every editor does.
