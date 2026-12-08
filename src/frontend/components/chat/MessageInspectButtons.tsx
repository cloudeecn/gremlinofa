import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Message } from '../../../shared/protocol/types';
import { gremlinClient } from '../../client';
import JsonViewModal, { type JsonViewContent } from './JsonViewModal';
import { INFO_BAR_BUTTON } from './MessageInfoBar';

interface MessageInspectButtonsProps {
  message: Message<unknown>;
  /** Enables the request view. Omitted where the list isn't a stored chat. */
  chatId?: string;
}

async function loadRequest(chatId: string, messageId: string): Promise<JsonViewContent> {
  const request = await gremlinClient.previewChatRequest(chatId, messageId);
  const headers = request.headers ? ` · headers ${JSON.stringify(request.headers)}` : '';
  return {
    text: request.json,
    caption: `${request.call}(…) · ${request.apiType} · ${request.modelId}${headers}`,
  };
}

/**
 * Debug views for one message: its stored record (🔍) and the provider request
 * the chat's current model would get for the context ending at it (🧾).
 */
export default function MessageInspectButtons({ message, chatId }: MessageInspectButtonsProps) {
  const [view, setView] = useState<'record' | 'request' | null>(null);

  return (
    <>
      <button
        type="button"
        onClick={() => setView('record')}
        className={`${INFO_BAR_BUTTON} hover:text-gray-700`}
        title="View message JSON"
      >
        🔍
      </button>
      {chatId && (
        <button
          type="button"
          onClick={() => setView('request')}
          className={`${INFO_BAR_BUTTON} hover:text-gray-700`}
          title="View request context"
        >
          🧾
        </button>
      )}
      {/* Portaled: the info bar is not a safe containing block for a fixed overlay */}
      {view === 'record' &&
        createPortal(
          <JsonViewModal
            title="Message JSON"
            onClose={() => setView(null)}
            load={() => ({ text: JSON.stringify(message, null, 2) })}
          />,
          document.body
        )}
      {view === 'request' &&
        chatId &&
        createPortal(
          <JsonViewModal
            title="Request context"
            onClose={() => setView(null)}
            load={() => loadRequest(chatId, message.id)}
          />,
          document.body
        )}
    </>
  );
}
