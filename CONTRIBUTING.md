# Contributing to CometChat Documentation

Thank you for your interest in contributing to the CometChat documentation! We welcome contributions from the community to help improve our documentation and make it more valuable for all users.

## Getting Started

The CometChat documentation is hosted at [https://cometchat.com/docs](https://cometchat.com/docs) and the source files are maintained in this repository.

### Prerequisites

- A GitHub account
- Basic knowledge of Markdown
- Familiarity with Git and GitHub workflows

## How to Contribute

### Reporting Issues

If you find an issue with the documentation, such as:

- Inaccurate information
- Missing content
- Typographical errors
- Broken links
- Unclear explanations

Please [submit an issue](https://github.com/cometchat/docs/issues/new) with the following information:

- A clear title describing the issue
- The URL or file path of the page where the issue is found
- A detailed description of the issue
- If possible, a suggestion for how to fix the issue

### Submitting Changes

1. **Fork the repository** to your GitHub account.
2. **Create a new branch** from the `main` branch for your changes.
   - Use descriptive branch names following our [branch naming convention](.github/branch-naming-convention.md)
   - For community contributors: `fix/description`, `docs/improvement-description`, or `community/contribution-description`
   - Examples: `fix/typo-in-getting-started`, `docs/clarify-authentication-steps`, `community/add-code-example`
   - Note: `feature/`, `release/`, `chore/` and `hotfix/` branches are restricted to CometChat organization members only
3. **Make your changes** to the documentation.
4. **Commit your changes** with a clear commit message.
5. **Push your changes** to your fork.
6. **Submit a pull request** to the main repository.

#### The `llms` check

`llms.txt` and `llms-pages.mdx` (the page index for AI agents) are generated from `docs.json` and each page's frontmatter. Adding, moving or renaming a page, or changing a title or description, changes them.

- **Out of date: a warning, nothing to do.** After your PR merges, the `llms.txt regenerate` workflow regenerates both files on `main` and opens (or updates) one pull request from `docs/llms-regenerate`. If you'd rather include them in your PR, run the generator (Node 18 or later, no install needed) and commit both files:

  ```bash
  node scripts/llms/generate-llms.mjs
  git add llms.txt llms-pages.mdx
  ```

- **An error: fix it before merge.** The check fails on a structural problem: the index linking a page that has no file or is redirected, a navigation page that a `docs.json` redirect hides (remove the redirect or the nav entry, or list the page in `redirectedNavAllowed` in `scripts/llms/llms.config.json`), or a section that was hidden, renamed or removed in `docs.json` (update `hiddenSections` as the message says).

`node scripts/llms/generate-llms.mjs --check` runs the same check locally: exit 1 is an error, exit 2 means the files are only out of date. Don't edit `llms.txt` or `llms-pages.mdx` by hand, and don't add an `llms-full.txt`: Mintlify generates that one.

### Pull Request Process

1. Ensure your PR has a clear title and description explaining the changes you've made.
2. Link any related issues in the PR description using GitHub keywords (e.g., "Fixes #123").
3. Your PR will be reviewed by the documentation team.
4. Address any feedback or requested changes from reviewers.
5. Once approved, your changes will be merged into the main branch.

## Documentation Guidelines

### Style Guide

- Use clear, concise language
- Write in present tense
- Use active voice
- Be inclusive and respectful
- Follow the existing formatting and structure of the documentation

### Markdown Formatting

- Use ATX-style headings with a space after the `#` (e.g., `# Heading 1`)
- Use backticks for inline code and triple backticks for code blocks
- Include language identifiers with code blocks when applicable (e.g., ```javascript)
- Use relative links for internal documentation references

## Code of Conduct

Please note that this project is governed by our [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## License

By contributing to the CometChat documentation, you agree that your contributions will be licensed under the same license as the repository.

## Questions?

If you have any questions about contributing, please [contact our support team](https://app.cometchat.com/signup) or open an issue in the repository.
