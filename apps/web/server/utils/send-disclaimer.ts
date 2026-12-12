/**
 * The token's send disclaimer, appended on its own line to a message the model
 * wrote.
 *
 * Applied here, in the send handlers, rather than asked of the model: a model
 * told to sign its messages can forget, reword or drop the line, and the people
 * receiving them are exactly who it is for. The tool's response names what was
 * appended, so the model can tell the user and does not add a sign-off of its
 * own.
 */
export function withSendDisclaimer(text: string, disclaimer: string | undefined): string {
  return disclaimer ? `${text}\n\n${disclaimer}` : text
}

/** A photo caption with the disclaimer: the disclaimer alone when there is no caption, nothing when neither. */
export function captionWithDisclaimer(caption: string | undefined, disclaimer: string | undefined): string | undefined {
  return caption?.trim() ? withSendDisclaimer(caption, disclaimer) : disclaimer || undefined
}

/**
 * A poll question with the disclaimer on its own line. Polls have no caption,
 * so the question carries it, and the platform's question limit then covers
 * both: refused (400) rather than clipped, naming both lengths, since clipping
 * would cut the question or the disclaimer and the caller can shorten either.
 */
export function pollQuestionWithDisclaimer(question: string, disclaimer: string | undefined, limit: number): string {
  const full = withSendDisclaimer(question, disclaimer)
  if ([...full].length > limit) {
    throw createError({
      statusCode: 400,
      message: `The poll question is ${[...question].length} characters and this token's disclaimer `
        + `("${disclaimer}") is appended to it, which makes ${[...full].length}; the limit is ${limit}. `
        + 'Shorten the question.',
    })
  }
  return full
}

