import { AppError } from '../errors/index.js';

// JSON-RPC codes used by both transports, without loading the MCP SDK.
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export function toolError(error: unknown) {
  if (error instanceof AppError) {
    // A missing resource (404) is also InvalidParams.
    const code = error.statusCode >= 400 && error.statusCode < 500 ? INVALID_PARAMS : INTERNAL_ERROR;
    return { code, message: error.message, data: { errorCode: error.code } };
  }
  if (error instanceof Error && error.name === 'ZodError') {
    return {
      code: INVALID_PARAMS,
      message: `Validation error: ${error.message}`,
      data: { errorCode: 'VALIDATION_ERROR' },
    };
  }
  return {
    code: INTERNAL_ERROR,
    message: error instanceof Error ? error.message : 'Internal server error',
    data: { errorCode: 'INTERNAL_ERROR' },
  };
}
