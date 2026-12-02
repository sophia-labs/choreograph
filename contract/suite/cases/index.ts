/** Every case of the suite, by family. A family owner (lanes C4–C12) adds its file here. */

import type { Case } from "../case.js";
import { A_CASES } from "./a.js";
import { B_CASES } from "./b.js";
import { C_CASES } from "./c.js";
import { D_CASES } from "./d.js";
import { F_CASES } from "./f.js";
import { INVENTORY_CASES } from "./inventory.js";
import { K_CASES } from "./k.js";
import { L_CASES } from "./l.js";
import { M_CASES } from "./m.js";

export const ALL_CASES: readonly Case[] = [
	...INVENTORY_CASES,
	...K_CASES,
	...A_CASES,
	...B_CASES,
	...C_CASES,
	...D_CASES,
	...F_CASES,
	...L_CASES,
	...M_CASES,
];
