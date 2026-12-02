# Security Audit — <project / repo / issue>

Copy this template into the cloned repo's `docs/SECURITY.md` (or the path named in the Linear issue). Post a short summary as a comment on the corresponding Linear issue.

## Scope

- Issue: <NIN-xxx>
- Repositories reviewed: <repo names and commit/branch>
- Date: <YYYY-MM-DD>
- Reviewer: <project-coordinator session ID>

## Method

- [ ] Threat surface enumerated (entry points, auth boundaries, data stores)
- [ ] Dependencies and pinning checked
- [ ] Input validation and output encoding checked
- [ ] Secrets and credentials handling checked
- [ ] Least privilege for CI/CD and deployment checked
- [ ] Adversarial challenge performed: assumed the design is wrong and tried to break it

## Findings

| Severity | Location | Problem | Impact | Remediation | Status |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

Severity: Critical / High / Medium / Low / Informational. Include file and line references. If a category has no finding, state what was checked.

## Residual risk

- <risk and why it is accepted>
- Confidence: <high / medium / low> with reasons

## Approval

- [ ] Findings addressed or explicitly accepted
- [ ] Approval request posted as a Linear issue comment if required by its labels (for example `gate:human-confirm`); proceed with the safest default and record the assumption for later review — do not wait for a chat reply
