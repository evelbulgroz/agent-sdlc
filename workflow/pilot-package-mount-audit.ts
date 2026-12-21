export const PILOT_PACKAGE_MOUNTS = [
	['/work', 'rw'], ['/evidence', 'rw'], ['/tmp', 'rw', 'tmpfs'],
	['/store', 'ro'], ['/tools/pnpm', 'ro'], ['/tools/bin/node', 'ro'], ['/etc/hosts', 'ro'],
] as const;

export const PILOT_PACKAGE_MOUNT_AUDIT = `
const fs = require("node:fs");
const rows = fs.readFileSync(0, "utf8").trim().split("\\n").map(line => line.split(" "));
for (const [target, mode, filesystem] of ${JSON.stringify(PILOT_PACKAGE_MOUNTS)}) {
  const exact = rows.filter(row => row[4] === target);
  const [mount] = exact;
  const separator = mount?.indexOf("-");
  if (exact.length !== 1 || separator < 6 || !mount[5]?.split(",").includes(mode) ||
      (filesystem && mount[separator + 1] !== filesystem) ||
      rows.some(row => row[4]?.startsWith(target + "/"))) {
    throw new Error("Unverified pilot package mount: " + target);
  }
}
`;
