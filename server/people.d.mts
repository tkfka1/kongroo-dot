// The people module is not themselves typechecked. This edge gives the typed domain modules a
// structural view of the people directory they receive.
export interface Profile {
  id: string;
  name: string;
  handle: string;
  source: string;
  logoUrl?: string;
}

export interface Person extends Profile {
  source: 'human';
}

export interface People {
  get(id: string): Person | undefined;
  all(): Person[];
}
