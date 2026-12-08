// Holds the SIGTERM exit open, as slow tracker I/O in the shutdown handler
// would, so in-flight pipeline code gets to run first every time.
const exit = process.exit.bind(process);
process.exit = (code) => {
  if (code !== 143) return exit(code);
  setTimeout(() => exit(code), 3_000);
};
