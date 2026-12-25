import { AuthBonusError } from "@pablozaiden/webapp/auth";
import { AuthError } from "./types";

export async function ceremonyResult<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AuthBonusError) {
      throw new AuthError(error.code, error.message, error.status);
    }
    throw error;
  }
}
