# docs/site

User-facing docs, written to drop into the site (`zlock-web/src/content/docs`, frontmatter + `navigation.json`).
Rule: any feature change updates these pages in the same change, and they are revised after live testing.
`test/docs/docs.test.ts` fails if a CLI command or config key is undocumented.
