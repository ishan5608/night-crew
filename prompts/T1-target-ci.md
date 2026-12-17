# Step T1 · CI with coverage for the target repo

You are working in the target repo, a copy of `{{UPSTREAM_NAME}}` (`{{UPSTREAM_REPO}}`). This is not the Night
Crew project. Make the smallest change that gives this repo a CI run with tests, coverage and a SonarQube scan.

## Create or change

1. `.github/workflows/ci.yml`: on push to `main` and on pull_request. One job named `tests`:
   - checkout with fetch-depth 0;
   - setup-python `{{PYTHON_VERSION}}`;
   - install the project and its test dependencies the way the project already does it (look at existing CI
     files, `pyproject.toml`, `setup.cfg`, `tox.ini`, `requirements*.txt`, `noxfile.py`);
   - `python -m coverage run -m pytest -q` then `python -m coverage xml`;
   - the SonarQube Cloud scan with the official action from SonarQube Cloud's GitHub Actions tutorial
     (`SonarSource/sonarqube-scan-action`, current major version) and secret `SONAR_TOKEN`.
2. `sonar-project.properties`: `sonar.projectKey={{SONAR_PROJECT_TARGET}}`, `sonar.organization={{SONAR_ORG}}`,
   `sonar.sources={{TARGET_PACKAGE_DIR}}`, `sonar.tests={{TARGET_TEST_DIR}}`,
   `sonar.python.coverage.reportPaths=coverage.xml`, and
   `sonar.python.version=3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 3.13, 3.14` (the project supports 3.7+, so SonarQube
   must not suggest newer-only syntax).
3. Coverage settings (in the existing config file the project uses, or `.coveragerc`): `relative_files = true`,
   `source = {{TARGET_PACKAGE_DIR}}`. Make sure `coverage.xml` and `.coverage` are gitignored.
4. If the repo already has workflows that publish packages, deploy docs, run on a schedule or need secrets we
   don't have, disable them by renaming to `.yml.disabled`, and list them in your answer. Keep the existing
   multi-version test workflow (`tests.yaml`) as it is: it is the 3.7–3.14 compatibility check on every PR.
5. Use the action versions that are current today: `actions/checkout@v7`, `actions/setup-python@v7`, and `SonarSource/sonarqube-scan-action@v9`.

## Running it locally

Use `{{TARGET_PYTHON}}` (it already has pytest and coverage, and no pip; don't install anything locally). Your
sandbox blocks sockets, so `tests/test_socketutils.py::test_socketutils_netstring` and `..._netstring_timeout`
always fail inside it. That's expected; they pass in CI. Run locally with `-k "not netstring"` and never edit them.

## Don't

- Don't change any source or test file.
- Don't add new dependencies beyond `coverage` and `pytest` if they're missing from the test setup.
- Don't commit, push or create branches.

## Done when

Running the same steps locally works: `{{TARGET_PYTHON}} -m coverage run -m pytest -q -k "not netstring" &&
{{TARGET_PYTHON}} -m coverage xml` passes and creates `coverage.xml`. Say how long the tests took.
