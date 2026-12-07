# claude-mod-todo-list

- Gate: `npm run check`. `validate` and `test` need the local `claude` CLI; CI runs `typecheck`, `lint:rules` and `test:viewer`. `lint:rules` (`scripts/check-rules.mjs`) enforces the code rules and says how to fix each failure.
- Load the `plugin-authoring` skill before writing a hook.
- Keep logic out of `register.tsx`: it only wires hooks to modules under `hooks/`.
- Build with a `sonnet` implementation agent.
- Update `README.md` when behavior changes.
