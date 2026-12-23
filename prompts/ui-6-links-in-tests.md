# UI 6 · Tests must not know the config's links

The video address in `config/crew.config.json` changed, and two tests failed: `tests/lib/config.test.ts` and `tests/agents/reporter.test.ts` have the old address in them. Make every test independent of the values in that file: use
made-up addresses in the tests, or compare with the value read from the config. Change tests only. Run `npm run typecheck && npm run lint && npm test`.
