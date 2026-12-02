'use strict';
(async () => {
  const sessionId = new URLSearchParams(location.search).get('session_id');
  history.replaceState(null, '', location.pathname);
  const message = document.getElementById('payment-result-message');
  if (!sessionId) { message.textContent = 'No checkout reference was found. Check your Stripe receipt or contact the bakery.'; return; }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch('/.netlify/functions/checkout-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }), signal: AbortSignal.timeout(12000)
      });
      const result = await response.json();
      if (!response.ok) throw new Error();
      if (result.paid) {
        message.textContent = `${result.mode === 'test' ? 'TEST MODE: ' : ''}Payment confirmed for order #${result.orderNumber}. Thank you!`;
        try {
          const cart = JSON.parse(sessionStorage.getItem('runty-smaller-cart-v1') || 'null');
          if (cart?.checkoutSubmission?.id === result.submissionId) sessionStorage.removeItem('runty-smaller-cart-v1');
        } catch {}
        return;
      }
      message.textContent = `Order #${result.orderNumber}: waiting for Stripe’s payment confirmation. Please do not submit another order.`;
    } catch { message.textContent = 'Your payment confirmation is not available yet. Check your Stripe receipt or contact the bakery before paying again.'; }
    if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 3000));
  }
})();
