from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
CHART = ROOT / "deploy" / "helm" / "tali-ui-demo"


def run(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=ROOT,
        env={**os.environ, **(env or {})},
        text=True,
        capture_output=True,
        check=False,
    )


def render_chart() -> list[dict[str, object]]:
    if shutil.which("helm"):
        result = run("helm", "template", "tali-ui-demo", str(CHART))
    else:
        result = run(
            "docker",
            "run",
            "--rm",
            "-v",
            f"{ROOT.as_posix()}:/workspace",
            "alpine/helm:3.18.4",
            "template",
            "tali-ui-demo",
            "/workspace/deploy/helm/tali-ui-demo",
        )
    assert result.returncode == 0, result.stderr
    return [item for item in yaml.safe_load_all(result.stdout) if item]


def test_default_docker_build_uses_the_release_runtime() -> None:
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert dockerfile == (ROOT / "deploy/Dockerfile.marketplace").read_text(encoding="utf-8")
    assert "apps/control/.output/server/index.mjs" in dockerfile
    assert "/opt/tali/helm/tali-UI-demo.tgz" in dockerfile
    assert "/api/health" in dockerfile


def test_compose_renders_one_stateless_ui_service() -> None:
    """Catch accidental restoration of the database, API, or persistent volume."""
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))

    assert list(compose["services"]) == ["tali-ui-demo"]
    service = compose["services"]["tali-ui-demo"]
    assert service["ports"] == ["127.0.0.1:18082:8080"]
    assert "volumes" not in service
    assert "environment" not in service
    assert "volumes" not in compose


def test_published_image_override_selects_the_ui_image() -> None:
    """Catch an override that deploys the retired all-in-one artifact."""
    override = yaml.safe_load(
        (ROOT / "docker-compose.images.yml").read_text(encoding="utf-8")
    )
    service = override["services"]["tali-ui-demo"]

    assert service["image"] == (
        "${TALI_UI_DEMO_IMAGE:-ghcr.io/idddd/tali-ui-demo}:"
        "${TALI_UI_DEMO_IMAGE_TAG:-latest}"
    )


def test_chart_renders_only_the_ui_deployment_and_service() -> None:
    """Catch a Chart that reintroduces a backend, database, Secret, or PVC."""
    resources = render_chart()
    assert sorted(item["kind"] for item in resources) == ["Deployment", "Service"]

    deployment = next(item for item in resources if item["kind"] == "Deployment")
    containers = deployment["spec"]["template"]["spec"]["containers"]
    assert len(containers) == 1
    container = containers[0]
    assert container["ports"] == [{"containerPort": 8080, "name": "http", "protocol": "TCP"}]
    assert container["readinessProbe"]["httpGet"]["path"] == "/api/health"
    assert container["livenessProbe"]["httpGet"]["path"] == "/api/health"


def test_workflow_publishes_ui_image_and_same_embedded_chart() -> None:
    """Catch publication drift between the image and its embedded OCI Chart."""
    workflow = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "container-images.yml").read_text(
            encoding="utf-8"
        )
    )
    jobs = workflow["jobs"]
    serialized = yaml.safe_dump(jobs)

    assert set(jobs) == {"build", "release"}
    assert serialized.count("docker/build-push-action") == 1
    assert "ghcr.io/${GITHUB_REPOSITORY_OWNER,,}/tali-ui-demo" in serialized
    assert "/opt/tali/helm/tali-UI-demo.tgz" in serialized
    assert "helm push" in serialized
    assert "/charts" in serialized
    assert "/opt/agenteval" not in serialized


def test_compose_cli_resolves_the_ui_service() -> None:
    """Catch interpolation or merge errors not visible from individual YAML files."""
    result = run("docker", "compose", "config", "--format", "json")
    assert result.returncode == 0, result.stderr
    compose = json.loads(result.stdout)
    assert list(compose["services"]) == ["tali-ui-demo"]
