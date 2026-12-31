import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const skillCatalog = defineRpc({ name: "board.skill-catalog", input: z.strictObject({}), output: z.array(z.object({ name: z.string(), description: z.string() })) });
