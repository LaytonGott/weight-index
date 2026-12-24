/** Torrents people already share follow one of two conventions. The name shows which.
    OpenFace also puts the revision in the name. The other convention does not. */
export const plainName = (repo: string) => repo.replace("/","__");
export const openfaceName = (repo: string, commit: string) => repo.replace("/","--") + "@" + commit.slice(0,12);
