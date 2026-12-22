import $ from "dax";

const tag = await $`git describe --tags --abbrev=0 main`.text();
await $`git log ${tag}..main --no-merges --reverse --format="- %s (%h)"`;
