import { toolResultDisplayText } from '@factory/utils/messages';

import {
  DefaultTool,
  renderToolResultText,
} from '@/components/tools/implementations/DefaultTool';
import type { ToolComponent } from '@/components/tools/registry/types';

export function createReadSessionTool(): ToolComponent {
  return {
    ...DefaultTool,

    /** The preview names the session read; the transcript is for the model. */
    renderResult(props) {
      if (props.isError) return DefaultTool.renderResult(props);
      const [header = ''] = toolResultDisplayText(props.result).split('\n\n');
      return renderToolResultText({
        text: header,
        isError: false,
        contentWidth: props.contentWidth,
        mode: 'preview',
      });
    },
  };
}
