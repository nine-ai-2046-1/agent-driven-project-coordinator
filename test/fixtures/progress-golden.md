## Progress — verify (NIN-365)

### 1. 做咗咩 (Changed)
- **Summary:** add adpc progress CLI with 5-part evidence gate
- **Files:** packages/adpc/src/progress.ts, packages/adpc/src/cli.ts

### 2. 點解 (Why / Acceptance)
Enforce NIN-365 five-part auditable progress comment and reject missing exit codes.

### 3. 證據 (Evidence)
```text
$ npm --prefix packages/adpc run check
exit=0
48/48 tests passed
```

### 4. 未解 / 風險 (Risk)
none

### 5. 下一步 (Next)
Open PR for independent review.
