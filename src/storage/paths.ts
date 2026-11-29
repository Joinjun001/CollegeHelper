import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

const LocatorPattern = /^(course-resource|module-item):(\d+)$/;
const IdPattern = /^\d+$/;

export type DataDirEnvironment = Partial<Record<
  "COLLEGEHELPER_DATA_DIR" | "CLAUDE_PLUGIN_DATA" | "XDG_DATA_HOME" | "APPDATA",
  string | undefined
>> & Record<string, string | undefined>;

/**
 * 데이터 폴더를 정한다. 플러그인 설치 폴더는 업데이트 때 바뀌므로 쓰지 않는다.
 * 우선순위: COLLEGEHELPER_DATA_DIR → CLAUDE_PLUGIN_DATA → OS 앱 데이터 폴더
 */
export function resolveDataDir(
  env: DataDirEnvironment = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const explicit = env.COLLEGEHELPER_DATA_DIR?.trim();
  if (explicit) return explicit;
  const pluginData = env.CLAUDE_PLUGIN_DATA?.trim();
  if (pluginData) return pluginData;
  if (platform === "darwin") return join(home, "Library", "Application Support", "CollegeHelper");
  if (platform === "win32") return join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "CollegeHelper");
  return join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "collegehelper");
}

export function assertCourseId(courseId: string): string {
  if (!IdPattern.test(courseId)) throw new Error("과목 ID 형식이 올바르지 않습니다.");
  return courseId;
}

export function parseLocator(locator: string): { kind: "course-resource" | "module-item"; id: string } {
  const match = LocatorPattern.exec(locator);
  if (!match?.[1] || !match[2]) throw new Error("학습자료 식별자 형식이 올바르지 않습니다.");
  return { kind: match[1] as "course-resource" | "module-item", id: match[2] };
}

/** `course-resource:678` → `course-resource-678` */
export function materialFolderName(locator: string): string {
  const { kind, id } = parseLocator(locator);
  return `${kind}-${id}`;
}

export function courseDir(dataDir: string, courseId: string): string {
  return join(dataDir, `course-${assertCourseId(courseId)}`);
}

export function materialDir(dataDir: string, courseId: string, locator: string): string {
  return join(courseDir(dataDir, courseId), materialFolderName(locator));
}

/** 임시 파일에 쓴 뒤 rename으로 교체한다. 중간에 꺼져도 반쯤 쓰인 파일이 남지 않는다. */
export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, data, { mode: FILE_MODE });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}
