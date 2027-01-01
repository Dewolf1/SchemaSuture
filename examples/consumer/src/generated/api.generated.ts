// Simulated generated file — SchemaSuture must skip *.generated.ts files.
export async function generatedCancelOrder(orderId: string): Promise<Response> {
  return fetch(`https://api.meridian.example.com/v1/orders/${orderId}`, {
    method: "DELETE"
  });
}
