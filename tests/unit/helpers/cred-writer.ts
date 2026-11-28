import { addCredential } from "../../../src/config/credentials.ts";

const [tag, count] = [process.argv[2]!, Number(process.argv[3])];
for (let i = 0; i < count; i++) addCredential(`p-${tag}-${i}`, `key-${tag}-${i}`);
