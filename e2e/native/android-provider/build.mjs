// Builds the test provider with the tools of the SDK and returns the path of the APK.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function buildProvider(sdk, out) {
  const source = import.meta.dirname;
  const newest = (directory) => path.join(sdk, directory, fs.readdirSync(path.join(sdk, directory)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1));
  const tool = (name) => path.join(newest("build-tools"), name);
  const android = path.join(newest("platforms"), "android.jar");
  const java = process.env.JAVA_HOME ?? "/opt/homebrew/opt/openjdk@21";
  const environment = { ...process.env, JAVA_HOME: java, PATH: `${java}/bin:${process.env.PATH}` };
  const run = (program, ...args) => execFileSync(program, args, { cwd: out, env: environment, stdio: ["ignore", "ignore", "inherit"] });
  run(tool("aapt2"), "link", "-o", "files.apk", "-I", android, "--manifest", path.join(source, "AndroidManifest.xml"));
  run("javac", "--release", "11", "-cp", android, "-d", ".", path.join(source, "Files.java"));
  run(tool("d8"), "--lib", android, "--output", ".", "paige/test/files/Files.class");
  run("zip", "-q", "files.apk", "classes.dex");
  // Gradle makes this key when it builds the app.
  run(tool("apksigner"), "sign", "--ks", path.join(process.env.HOME, ".android/debug.keystore"), "--ks-pass", "pass:android", "files.apk");
  return path.join(out, "files.apk");
}
