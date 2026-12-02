/**
 * #1095: the "Customer channels" button at the top of a channel page
 *
 * the arrow is drawn by CSS so it is neither read out nor part of the translated label
 */
import { Button } from '@d-contact/ui-react';
import './customer-channels.css';

export function BackButton({
  label,
  isDisabled,
  onPress,
}: {
  label: string;
  isDisabled?: boolean;
  onPress(): void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="cc-back"
      {...(isDisabled !== undefined ? { isDisabled } : {})}
      onPress={onPress}
    >
      <span className="cc-back__arrow" aria-hidden="true" />
      {label}
    </Button>
  );
}
