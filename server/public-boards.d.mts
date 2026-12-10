// Public boards are fixed data in code; the domain board module only reads the list.
export interface PublicBoard {
  id: string;
  category: string;
  title: string;
  description: string;
}

export const publicBoards: PublicBoard[];
