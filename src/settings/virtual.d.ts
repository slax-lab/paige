/** Made by scripts/licences.mjs during the build. `texts` of a part are positions in the list of all texts. */
declare module "virtual:licences" {
  const licences: {
    parts: { name: string; version: string; licence: string; source: string; texts: number[] }[];
    texts: string[];
  };
  export default licences;
}
