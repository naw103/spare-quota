/**
 * This build's code version: raised whenever spare-quota's behaviour or the shape of what it
 * stores changes. Sessions record the highest version they have seen in the shared store,
 * and a session running an older build than that stops writing shared figures (see the
 * Claude adapter), so code left running from before a fix can't undo it.
 */
export const CODE_VERSION = 14
