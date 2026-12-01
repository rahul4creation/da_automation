import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPaths = [
  path.join(repoRoot, "DA AUTOMATION UI LIVE DUPLICATE", "server", "index.js"),
  path.join(repoRoot, "DA AUTOMATION UI", "server", "index.js")
];

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

async function waitForHealth(baseUrl, child) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // The child may still be binding its port.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Test server did not become healthy");
}

for (const serverPath of serverPaths) {
  test(`project IDs are unique across users in ${path.basename(path.dirname(path.dirname(serverPath)))}`, { concurrency: false }, async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "da-project-test-"));
    const projectRoot = path.join(temp, "projects");
    const userStore = path.join(temp, "users.json");
    let child;
    let output = "";

    try {
      await mkdir(projectRoot);
      await writeFile(userStore, JSON.stringify([
        { username: "User_One", password: "test-only-one" },
        { username: "User_Two", password: "test-only-two" }
      ]));
      const port = await freePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      child = spawn(process.execPath, [serverPath], {
        cwd: path.dirname(path.dirname(serverPath)),
        env: {
          ...process.env,
          API_HOST: "127.0.0.1",
          API_PORT: String(port),
          DA_PROJECTS_ROOT: projectRoot,
          DA_USER_STORE_PATH: userStore
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      await waitForHealth(baseUrl, child);

      async function create(username) {
        const response = await fetch(`${baseUrl}/api/projects`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ actorUserName: username, projectName: "Shared Project", projectId: "shared-project", targetPlatform: "Grafana" })
        });
        return { status: response.status, body: await response.json() };
      }

      const first = await create("User_One");
      const second = await create("User_Two");
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(first.body.project.projectId, "shared-project");
      assert.notEqual(second.body.project.projectId, first.body.project.projectId);
      assert.equal(first.body.project.projectName, "Shared Project");
      assert.equal(second.body.project.projectName, "Shared Project");
      assert.equal(second.body.project.targetPlatform, "Grafana");
      assert.equal((await create("User_One")).status, 409);
      assert.equal((await create("User_Two")).status, 409);

      for (const [username, expectedId] of [["User_One", first.body.project.projectId], ["User_Two", second.body.project.projectId]]) {
        const response = await fetch(`${baseUrl}/api/projects?actorUserName=${username}`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.projects.map((project) => project.projectId), [expectedId]);
        const state = JSON.parse(await readFile(path.join(projectRoot, expectedId, "workflow-state.json"), "utf8"));
        assert.equal(state.ownerUserName, username);
      }
      assert.equal((await readdir(projectRoot)).length, 2);
    } catch (error) {
      error.message += `\nTest server output: ${output.slice(-2000)}`;
      throw error;
    } finally {
      if (child && child.exitCode === null) {
        child.kill();
        await once(child, "exit");
      }
      if (path.dirname(path.resolve(temp)).toLowerCase() === path.resolve(os.tmpdir()).toLowerCase()) {
        await rm(temp, { recursive: true, force: true });
      }
    }
  });
}
