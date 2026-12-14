# Publishing this repo

A checklist for putting this on GitHub under a new account.

## 1. Check the names

The repository is wired for **PsychMind/OpenBudget**:

```sh
grep -rn '<your-\|oc-budget-rune.git' README.md docs/index.html plugin.toml
```

That must print nothing. The plugin's own id stays `oc-budget-rune`, which is independent of the
repository's name.

## 2. Create the repository

```sh
git init -b main
git add -A
git commit -m "OpenBudget 2.6.0"
git remote add origin git@github.com:PsychMind/OpenBudget.git
git push -u origin main
```

Commit with the new account's identity; `git config user.name` and `user.email` should be set
locally for this repository if your global identity belongs to another account:

```sh
git config user.name "Your Name"
git config user.email "you@example.com"
```

## 3. Turn on GitHub Pages

Repository **Settings › Pages**:

- **Source:** Deploy from a branch
- **Branch:** `main`, **folder:** `/docs`

The site is then at `https://psychmind.github.io/OpenBudget/`. `docs/.nojekyll` is
already there so the files are served as-is.

## 4. Round out the listing

- A one-line description: "OpenCode Go usage for Rune: a header ring, a card and a dashboard."
- Topics: `opencode`, `rune`, `plugin`, `usage`, `dashboard`.
- A **v2.4.0** tag and release, with `CHANGELOG.md` copied into the notes.
- Optional social preview: `docs/img/dashboard.png`.

## 5. After a push

Rune asks to enable the plugin again whenever its files change, so a `git pull` plus a restart
shows a fresh trust prompt — that is expected, not a bug.
