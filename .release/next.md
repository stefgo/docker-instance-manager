<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### Containers with a trailing slash in a volume path update again

A container whose volume was given as `/data/` instead of `/data` could not be updated since
1.10.3. Docker refused the new container with "Duplicate mount point", and the old one was
started again. Its data was never at risk. The fix is in the agent, so update the clients as well.
