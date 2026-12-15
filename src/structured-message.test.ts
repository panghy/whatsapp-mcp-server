import { describe, it, expect } from 'vitest'
import { TransformedMessage } from './message-transformer'
import { toStructuredMessage, structuredMessageSchema } from './structured-message'

const baseTimestamp = '2024-01-01T00:00:00.000Z'

describe('toStructuredMessage', () => {
  it('projects a regular text message and preserves inline mentions verbatim', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'm1',
      timestamp: baseTimestamp,
      sender: { name: 'Alice', phone: '+111' },
      text: 'Hi @Bob:+222 and @Charlie:+333',
      mentionedJids: ['bob@s.whatsapp.net', 'charlie@s.whatsapp.net'],
      isFromMe: false
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.sender).toEqual({ name: 'Alice', phone: '+111', isMe: false })
    expect(out.text).toBe('Hi @Bob:+222 and @Charlie:+333')
    expect((out as any).mentionedJids).toBeUndefined()
    expect(out.replyTo).toBeUndefined()
    expect('messageId' in out).toBe(false)
  })

  it('projects a reply to structured replyTo and drops replyToMessageId', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'm2',
      timestamp: baseTimestamp,
      sender: { name: 'Replier', phone: '+222' },
      text: 'me too',
      replyToMessageId: 'orig-1',
      replyTo: {
        messageId: 'orig-1',
        senderName: 'Original Sender',
        senderPhone: '+111',
        fullText: 'a longer original text body that should be summarised',
        preview: 'a longer original text body that should be summa'
      }
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.replyTo).toEqual({
      sender: { name: 'Original Sender', phone: '+111' },
      preview: 'a longer original text body that should be summa'
    })
    expect('messageId' in out).toBe(false)
    expect('messageId' in (out.replyTo as object)).toBe(false)
    expect((out as any).replyToMessageId).toBeUndefined()
  })

  it('omits all four messageId variants by default for replies/deletes/edits', () => {
    const reply: TransformedMessage = {
      type: 'message',
      messageId: 'r1',
      timestamp: baseTimestamp,
      sender: { name: 'Replier', phone: '+222' },
      text: 'reply',
      replyTo: {
        messageId: 'orig-1',
        senderName: 'Original Sender',
        senderPhone: '+111',
        fullText: 'orig',
        preview: 'orig'
      }
    }
    const replyOut = toStructuredMessage(reply)
    expect('messageId' in replyOut).toBe(false)
    expect('messageId' in (replyOut.replyTo as object)).toBe(false)
    expect(replyOut.replyTo!.sender).toEqual({ name: 'Original Sender', phone: '+111' })
    expect(replyOut.replyTo!.preview).toBe('orig')
  })

  it('includes all four messageId variants when includeMessageIds=true', () => {
    const reply: TransformedMessage = {
      type: 'message',
      messageId: 'r1',
      timestamp: baseTimestamp,
      sender: { name: 'Replier', phone: '+222' },
      text: 'reply',
      replyTo: {
        messageId: 'orig-1',
        senderName: 'Original Sender',
        senderPhone: '+111',
        fullText: 'orig',
        preview: 'orig'
      }
    }
    const replyOut = toStructuredMessage(reply, { includeMessageIds: true })
    expect(replyOut.messageId).toBe('r1')
    expect(replyOut.replyTo!.messageId).toBe('orig-1')

    const del: TransformedMessage = {
      type: 'message_deleted',
      messageId: 'del-1',
      timestamp: baseTimestamp,
      deletedBy: { name: 'Deleter', phone: '+222' },
      deletedMessage: {
        messageId: 'orig-d',
        text: 'oops',
        sender: { name: 'Original', phone: '+111' }
      }
    }
    const delOut = toStructuredMessage(del, { includeMessageIds: true })
    expect(delOut.messageId).toBe('del-1')
    expect(delOut.deletedMessage!.messageId).toBe('orig-d')

    const edit: TransformedMessage = {
      type: 'message_edited',
      messageId: 'edit-1',
      timestamp: baseTimestamp,
      editedBy: { name: 'Editor', phone: '+222' },
      editedMessage: {
        messageId: 'orig-e',
        originalText: 'old',
        newText: 'new',
        sender: { name: 'Original', phone: '+111' }
      }
    }
    const editOut = toStructuredMessage(edit, { includeMessageIds: true })
    expect(editOut.messageId).toBe('edit-1')
    expect(editOut.editedMessage!.messageId).toBe('orig-e')
  })

  it('preserves the forwarded flag', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'm3',
      timestamp: baseTimestamp,
      sender: { name: 'Fwd', phone: '+999' },
      text: 'fyi',
      forwarded: true
    }
    const out = toStructuredMessage(input)
    expect(out.forwarded).toBe(true)
  })

  it('projects an unsupported attachment with reason and mimeType', () => {
    const input: TransformedMessage = {
      type: 'unsupported_attachment',
      messageId: 'm4',
      timestamp: baseTimestamp,
      sender: { name: 'Sender', phone: '+1' },
      filename: 'big.zip',
      mimeType: 'application/zip',
      fileSize: 9999999,
      reason: 'unsupported_type'
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.attachment).toEqual({
      filename: 'big.zip', mimeType: 'application/zip', fileSize: 9999999, reason: 'unsupported_type'
    })
    expect(out.sender).toEqual({ name: 'Sender', phone: '+1', isMe: false })
  })

  it('projects an image attachment with kind and url when mediaBaseUrl is provided', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'img-1',
      timestamp: baseTimestamp,
      sender: { name: 'Sender', phone: '+1' },
      text: '[Attachment: photo.jpg]',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      fileSize: 1024,
      kind: 'image'
    }
    const out = toStructuredMessage(input, { mediaBaseUrl: 'http://127.0.0.1:8080/media/default' })
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.attachment).toEqual({
      kind: 'image',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      fileSize: 1024,
      url: 'http://127.0.0.1:8080/media/default/img-1'
    })
  })

  it('projects a voice note with durationSeconds and kind=voice', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'voice-1',
      timestamp: baseTimestamp,
      sender: { name: 'Sender', phone: '+1' },
      text: '[Attachment: attachment_voice-1]',
      filename: 'attachment_voice-1',
      mimeType: 'audio/ogg; codecs=opus',
      fileSize: 4096,
      kind: 'voice',
      durationSeconds: 12
    }
    const out = toStructuredMessage(input, { mediaBaseUrl: 'http://127.0.0.1:8080/media/default' })
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.attachment).toEqual({
      kind: 'voice',
      filename: 'attachment_voice-1',
      mimeType: 'audio/ogg; codecs=opus',
      fileSize: 4096,
      durationSeconds: 12,
      url: 'http://127.0.0.1:8080/media/default/voice-1'
    })
  })

  it('omits attachment.url when mediaBaseUrl is not provided', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'sticker-1',
      timestamp: baseTimestamp,
      sender: { name: 'Sender', phone: '+1' },
      filename: 'attachment_sticker-1',
      mimeType: 'image/webp',
      fileSize: 2048,
      kind: 'sticker'
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.attachment?.kind).toBe('sticker')
    expect(out.attachment?.url).toBeUndefined()
  })

  it('strips a trailing slash on mediaBaseUrl before joining messageId', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'img-2',
      timestamp: baseTimestamp,
      sender: { name: 'Sender', phone: '+1' },
      filename: 'p.jpg',
      mimeType: 'image/jpeg',
      fileSize: 1,
      kind: 'image'
    }
    const out = toStructuredMessage(input, { mediaBaseUrl: 'http://127.0.0.1:9000/media/work/' })
    expect(out.attachment?.url).toBe('http://127.0.0.1:9000/media/work/img-2')
  })


  it('projects a system message with null sender and systemDetails', () => {
    const input: TransformedMessage = {
      type: 'system',
      messageId: 'm5',
      timestamp: baseTimestamp,
      systemType: 'number_change',
      details: { userName: 'Alice', oldNumber: '+111', newNumber: '+999' }
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.sender).toBeNull()
    expect(out.systemType).toBe('number_change')
    expect(out.systemDetails).toEqual({ userName: 'Alice', oldNumber: '+111', newNumber: '+999' })
    expect((out as any).details).toBeUndefined()
  })

  it('projects a deletion event with null top-level sender and populated deletedBy/deletedMessage', () => {
    const input: TransformedMessage = {
      type: 'message_deleted',
      messageId: 'del-1',
      timestamp: baseTimestamp,
      deletedBy: { name: 'Deleter', phone: '+222' },
      deletedMessage: {
        messageId: 'orig-1',
        text: 'oops',
        sender: { name: 'Original', phone: '+111' },
        timestamp: '2023-12-31T23:59:59.000Z'
      }
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.sender).toBeNull()
    expect(out.deletedBy).toEqual({ name: 'Deleter', phone: '+222' })
    expect(out.deletedMessage).toEqual({
      text: 'oops', timestamp: '2023-12-31T23:59:59.000Z'
    })
    expect('messageId' in (out.deletedMessage as object)).toBe(false)
  })

  it('projects an edit event with null top-level sender and editedBy/editedMessage', () => {
    const input: TransformedMessage = {
      type: 'message_edited',
      messageId: 'edit-1',
      timestamp: baseTimestamp,
      editedBy: { name: 'Editor', phone: '+222' },
      editedMessage: {
        messageId: 'orig-2',
        originalText: 'old',
        newText: 'new',
        sender: { name: 'Original', phone: '+111' }
      }
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.sender).toBeNull()
    expect(out.editedBy).toEqual({ name: 'Editor', phone: '+222' })
    expect(out.editedMessage).toEqual({ originalText: 'old', newText: 'new' })
    expect('messageId' in (out.editedMessage as object)).toBe(false)
  })

  it('marks sender.isMe true when isFromMe is true', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'm-me',
      timestamp: baseTimestamp,
      sender: { name: 'Me', phone: '+1234567890' },
      text: 'sent by me',
      isFromMe: true
    }
    const out = toStructuredMessage(input)
    expect(out.sender).toEqual({ name: 'Me', phone: '+1234567890', isMe: true })
  })

  it('projects reactions with sender.isMe and validates against the schema', () => {
    const input: TransformedMessage = {
      type: 'message',
      messageId: 'm-react',
      timestamp: baseTimestamp,
      sender: { name: 'Alice', phone: '+111' },
      text: 'hello',
      reactions: [
        { emoji: '👍', sender: { name: 'Bob', phone: '+222' }, isMe: false, timestamp: '2024-01-01T00:01:00.000Z' },
        { emoji: '❤️', sender: { name: '(me)', phone: null }, isMe: true, timestamp: '2024-01-01T00:02:00.000Z' }
      ]
    }
    const out = toStructuredMessage(input)
    expect(structuredMessageSchema.parse(out)).toEqual(out)
    expect(out.reactions).toEqual([
      { emoji: '👍', sender: { name: 'Bob', phone: '+222', isMe: false }, timestamp: '2024-01-01T00:01:00.000Z' },
      { emoji: '❤️', sender: { name: '(me)', phone: null, isMe: true }, timestamp: '2024-01-01T00:02:00.000Z' }
    ])
  })

  it('omits the reactions key when there are none', () => {
    const base: TransformedMessage = {
      type: 'message',
      messageId: 'm-noreact',
      timestamp: baseTimestamp,
      sender: { name: 'Alice', phone: '+111' },
      text: 'hello'
    }
    const withoutKey = toStructuredMessage(base)
    const withEmpty = toStructuredMessage({ ...base, reactions: [] })
    expect('reactions' in withoutKey).toBe(false)
    expect('reactions' in withEmpty).toBe(false)
    expect(withEmpty).toEqual(withoutKey)
  })
})

describe('structuredMessageSchema systemDetails validation', () => {
  const baseSystemMessage = {
    type: 'system' as const,
    timestamp: baseTimestamp,
    sender: null,
    text: null,
    systemType: 'group_update'
  }

  it('accepts omitted, empty, and heterogeneous record values for systemDetails', () => {
    expect(structuredMessageSchema.safeParse(baseSystemMessage).success).toBe(true)
    expect(structuredMessageSchema.safeParse({ ...baseSystemMessage, systemDetails: {} }).success).toBe(true)

    const richDetails = {
      actor: 'Alice',
      count: 3,
      encrypted: true,
      note: null,
      nested: { oldSubject: 'Old', newSubject: 'New' },
      participants: ['+111', '+222']
    }
    const parsed = structuredMessageSchema.parse({ ...baseSystemMessage, systemDetails: richDetails })
    expect(parsed.systemDetails).toEqual(richDetails)
  })

  it('rejects non-record values for systemDetails', () => {
    for (const invalid of [null, 'not-an-object', 42, ['a', 'b'], true]) {
      const result = structuredMessageSchema.safeParse({
        ...baseSystemMessage,
        systemDetails: invalid
      })
      expect(result.success).toBe(false)
    }
  })
})

