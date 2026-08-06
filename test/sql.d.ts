// Ambient only -- this file must not contain imports, or the wildcard module
// declaration below becomes an augmentation instead of a declaration.
declare module "*.sql?raw" {
  const content: string;
  export default content;
}
