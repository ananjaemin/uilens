/** Benchmark reports use a hardware family or architecture, never an exact chip model. */
export const cpuLabel = () => process.platform === "darwin" && process.arch === "arm64" ? "Apple Silicon" : process.arch;
