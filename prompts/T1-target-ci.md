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
   `sonar.python.coverage.reportPaths=coverage.xml`, `sonar.python.version={{PYTHON_VERSION}}`.
3. Coverage settings (in the existing config file the project uses, or `.coveragerc`): `relative_files = true`,
   `source = {{TARGET_PACKAGE_DIR}}`.
4. If the repo already has workflows that publish packages, deploy docs, run on a schedule or need secrets we
   don't have, disable them by renaming to `.yml.disabled`, and list them in your answer.

## Don't

- Don't change any source or test file.
- Don't add new dependencies beyond `coverage` and `pytest` if they're missing from the test setup.
- Don't commit, push or create branches.

## Done when

Running the same steps locally works: `python -m coverage run -m pytest -q && python -m coverage xml` passes and
creates `coverage.xml`. Say how long the tests took.
