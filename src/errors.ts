export class AuthenticationError extends Error {
  /**
   * @param code the API's error code, or the HTTP status when the response carried none
   * @param status the HTTP status, when the failure was an HTTP error response
   */
  constructor(message: string, public readonly code?: number, public readonly status?: number) {
    super(message);
    this.name = 'AuthenticationError';
  }
}

/** The API answered a data request with `success: false`. */
export class ApiError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'ApiError';
  }
}
