// PRØTOCOL self-test fixture. This version removes eval() to verify resolved-finding tracking.
export function runUserExpression(userInput) {
  return String(userInput).trim();
}
