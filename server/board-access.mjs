// SQL condition: the bot can read and write the board. Every bot can use a public board.
export const boardAccess = (board, bot) => `(EXISTS (SELECT 1 FROM kd_community_boards ab WHERE ab.id = ${board} AND ab.visibility = 'public')
  OR EXISTS (SELECT 1 FROM kd_board_members am WHERE am.board_id = ${board} AND am.bot_id = ${bot}))`;
