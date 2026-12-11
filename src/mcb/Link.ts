import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { Logger } from "./Logger";

type Choice = { label: string; value: string };

type Launcher = {
	label: string;
	roots: string[];
	listsInstances: boolean;
	resolveInstance(instanceDir: string): string;
};

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function subdirectories(dir: string): Choice[] {
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((entry) => isDirectory(path.join(dir, entry.name)))
		.map((entry) => ({ label: entry.name, value: path.join(dir, entry.name) }));
}

function dataDirs(appName: string, flatpakId: string): string[] {
	const home = os.homedir();
	switch (process.platform) {
		case "win32":
			return process.env.APPDATA
				? [path.join(process.env.APPDATA, appName)]
				: [];
		case "darwin":
			return [path.join(home, "Library", "Application Support", appName)];
		default:
			return [
				path.join(
					process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"),
					appName,
				),
				path.join(home, ".var", "app", flatpakId, "data", appName),
			];
	}
}

/** Prism nests the game folder in `.minecraft/` (or `minecraft/`). */
export function resolvePrismInstance(instanceDir: string): string {
	const base = path.basename(instanceDir);
	if (base === ".minecraft" || base === "minecraft") return instanceDir;
	const dotted = path.join(instanceDir, ".minecraft");
	if (isDirectory(dotted)) return dotted;
	const plain = path.join(instanceDir, "minecraft");
	return isDirectory(plain) ? plain : dotted;
}

function vanillaRoots(): string[] {
	const home = os.homedir();
	switch (process.platform) {
		case "win32":
			return process.env.APPDATA
				? [path.join(process.env.APPDATA, ".minecraft")]
				: [];
		case "darwin":
			return [path.join(home, "Library", "Application Support", "minecraft")];
		default:
			return [path.join(home, ".minecraft")];
	}
}

const LAUNCHERS: Launcher[] = [
	{
		label: "Vanilla Minecraft Launcher",
		roots: vanillaRoots(),
		listsInstances: false,
		resolveInstance: (dir) => dir,
	},
	{
		label: "Prism Launcher",
		roots: dataDirs("PrismLauncher", "org.prismlauncher.PrismLauncher").map(
			(dir) => path.join(dir, "instances"),
		),
		listsInstances: true,
		resolveInstance: resolvePrismInstance,
	},
	{
		label: "Modrinth App",
		roots: dataDirs("ModrinthApp", "com.modrinth.ModrinthApp").map((dir) =>
			path.join(dir, "profiles"),
		),
		listsInstances: true,
		resolveInstance: (dir) => dir,
	},
];

async function ask(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(question)).trim();
	} finally {
		rl.close();
	}
}

async function choose(
	title: string,
	choices: Choice[],
	multiple: boolean,
): Promise<string[]> {
	console.log(`\n${title}`);
	choices.forEach((choice, i) => console.log(`  ${i + 1}. ${choice.label}`));
	const hint = multiple ? "numbers separated by commas" : "a number";
	const answer = await ask(`Enter ${hint}, or press Enter to cancel: `);
	if (!answer) return [];

	const picked = answer
		.split(",")
		.map((s) => Number.parseInt(s.trim(), 10) - 1)
		.filter((i) => i >= 0 && i < choices.length)
		.map((i) => choices[i].value);
	if (picked.length === 0) throw new Error(`Invalid choice: "${answer}"`);
	return multiple ? picked : picked.slice(0, 1);
}

async function pickInstanceDir(): Promise<string | undefined> {
	const installed = LAUNCHERS.map((launcher) => ({
		launcher,
		root: launcher.roots.find(isDirectory),
	})).filter((entry) => entry.root);

	const CUSTOM = "custom";
	const [picked] = await choose(
		"Which launcher do you want to link into?",
		[
			...installed.map(({ launcher }, i) => ({
				label: launcher.label,
				value: String(i),
			})),
			{ label: "Custom path", value: CUSTOM },
		],
		false,
	);
	if (!picked) return undefined;

	if (picked === CUSTOM) {
		const custom = await ask("Path to the instance folder (contains saves/): ");
		return custom ? path.resolve(custom) : undefined;
	}

	const { launcher, root } = installed[Number(picked)];
	let instanceDir = root!;
	if (launcher.listsInstances) {
		const instances = subdirectories(root!);
		if (instances.length === 0) {
			throw new Error(`No instances found in ${root}`);
		}
		const [instance] = await choose("Which instance?", instances, false);
		if (!instance) return undefined;
		instanceDir = instance;
	}
	return launcher.resolveInstance(instanceDir);
}

/** Uses a junction on Windows to avoid requiring admin rights. Will never replace non-links. */
function ensureLink(target: string, linkPath: string): void {
	const existing = fs.lstatSync(linkPath, { throwIfNoEntry: false });
	if (existing) {
		if (!existing.isSymbolicLink()) {
			Logger.warn(
				`Skipping ${linkPath}: already exists and isn't a link. Remove it to relink.`,
			);
			return;
		}
		fs.rmSync(linkPath);
	}

	fs.mkdirSync(path.dirname(linkPath), { recursive: true });
	fs.symlinkSync(
		target,
		linkPath,
		process.platform === "win32" ? "junction" : undefined,
	);
	Logger.log(`Linked ${linkPath} -> ${target}`);
}

/** Links the project into the `datapacks` folder of the chosen worlds. */
export async function link(baseDir: string, name?: string): Promise<void> {
	const packDir = path.resolve(baseDir);
	if (!fs.existsSync(path.join(packDir, "pack.mcmeta"))) {
		throw new Error(
			`No pack.mcmeta found in ${packDir}. Is this an mcb project?`,
		);
	}
	const linkName = name ?? path.basename(packDir);

	const instanceDir = await pickInstanceDir();
	if (!instanceDir) {
		Logger.log("Cancelled.");
		return;
	}

	const savesDir = path.join(instanceDir, "saves");
	const worlds = isDirectory(savesDir) ? subdirectories(savesDir) : [];
	if (worlds.length === 0) {
		throw new Error(`No worlds found in ${savesDir}`);
	}

	const picked = await choose("Which world(s)?", worlds, true);
	if (picked.length === 0) {
		Logger.log("Cancelled.");
		return;
	}
	for (const world of picked) {
		ensureLink(packDir, path.join(world, "datapacks", linkName));
	}
}
