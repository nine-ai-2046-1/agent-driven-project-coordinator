# projects/

This folder is only a container for cloned project repositories. Do not clone directly into the workspace root.

Expected shape:

```
projects/
  <project-id>/
    <repo-name>/        # git clone from the URL named in the Linear issue
      docs/             # project docs and SECURITY.md live here (or per issue)
    <another-repo>/     # FE/BE/API multi-repo projects are supported
```

One `project-coordinator` worker may own several repos here. Another worker may work on a different issue for the same project; the registry in `../agent-registry.json` records which session owns which issue.

`shared/docs/` in the workspace root documents the coordinator kit itself, not a specific project.
