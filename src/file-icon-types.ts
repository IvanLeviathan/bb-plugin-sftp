const extensions: Record<string, string> = {
  php: "php", phtml: "php", php3: "php", php4: "php", php5: "php", php7: "php", php8: "php", phps: "php",
  json: "json", jsonc: "json", json5: "json", jsonl: "json",
  js: "js-official", mjs: "js-official", cjs: "js-official", ts: "typescript-official", mts: "typescript-official", cts: "typescript-official",
  jsx: "reactjs", tsx: "reactts", html: "html", htm: "html", css: "css", scss: "scss", sass: "sass", vue: "vue",
  py: "python", md: "markdown", mdx: "markdown", markdown: "markdown", yaml: "yaml", yml: "yaml", xml: "xml", xsd: "xml", sql: "sql",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", bmp: "image", ico: "image", tiff: "image", heic: "image", svg: "svg",
  zip: "zip", rar: "zip", "7z": "zip", tar: "zip", gz: "zip", bz2: "zip", xz: "zip", pdf: "pdf",
  mp3: "audio", wav: "audio", ogg: "audio", flac: "audio", m4a: "audio", mp4: "video", webm: "video", mov: "video", avi: "video", mkv: "video",
  ini: "config", conf: "config", config: "config", toml: "config", sh: "shell", bash: "shell", zsh: "shell", ps1: "shell", bat: "shell", cmd: "shell",
  txt: "text", log: "text", exe: "binary", dll: "binary", bin: "binary",
};

export function fileIconType(path: string): string | undefined {
  const name = path.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
  if (name === ".env" || name.startsWith(".env.")) return "dotenv";
  if ([".gitignore", ".gitattributes", ".gitmodules"].includes(name)) return "git";
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "docker";
  if (name === "package.json" || name === "package-lock.json") return "node";
  if (name === "composer.json" || name === "composer.lock") return "php";
  const extension = name.includes(".") ? name.split(".").pop()! : "";
  return Object.hasOwn(extensions, extension) ? extensions[extension] : undefined;
}
