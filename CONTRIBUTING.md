# Contributing to @model-action-protocol/core

Thanks for your interest in contributing to the Model Action Protocol.

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/YOUR_USERNAME/ModelActionProtocol.git`
3. Install dependencies: `npm install`
4. Run tests: `npm test`

## Development

```bash
npm run dev    # Watch mode for TypeScript compilation
npm test       # Run the TypeScript test suite
npm run build  # Build for production
```

The Python implementation lives in `python/`:

```bash
cd python
python -m venv .venv && .venv/bin/pip install -e ".[dev]"
.venv/bin/python -m pytest
```

A change to hashing, canonicalization or the wire models must keep both
implementations in step. Three checks hold them to that, and CI runs all of
them:

- `spec/fixtures/v0.1/` — frozen ledgers. Never edit them.
- `spec/vectors/v0.1/canonicalization.json` — RFC 8785 vectors both test
  suites read. Add a row when you find a value the two could disagree on.
- `npm run build && PYTHON=python/.venv/bin/python npm run test:differential`
  — each implementation writes random ledgers and the other verifies them.

## Pull Requests

- Create a feature branch from `main`
- Write tests for new functionality
- Ensure all tests pass before submitting
- Keep PRs focused — one feature or fix per PR
- Update the README if you're changing public API

## Reporting Issues

Open an issue with:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Node.js and TypeScript versions

## Code Style

- TypeScript strict mode
- Zod for runtime validation
- Runtime dependencies stay at `canonicalize` and `zod` (`ai` is a peer dependency, used only through the `generateText` you pass in)

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
