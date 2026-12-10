export class ApiError extends Error {
  constructor(status: number, message: string, code?: string);
  status: number;
  code?: string;
}
