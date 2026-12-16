import { rootCertificates } from "node:tls";

process.stdout.write(rootCertificates.join("\n"));
