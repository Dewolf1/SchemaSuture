import axios from "axios";

const http = axios.create({
  baseURL: "https://api.meridian.example.com"
});

export async function listTenantOrders(tenantId: string): Promise<string[]> {
  const res = await http.get("/v1/orders", {
    params: { tenantId }
  });
  const orders = res.data as Array<{ id: string; status: string }>;
  return orders.map((order) => `${order.id}:${order.status}`);
}

export async function fetchOrderStatus(orderId: string): Promise<string> {
  const { data } = await http.get(`/v1/orders/${orderId}`);
  return data.status as string;
}

// Unaffected call: endpoint is unchanged in v2 and only reads a stable field.
export async function checkOrderExists(orderId: string): Promise<string> {
  const { data } = await http.get(`/v1/orders/${orderId}`);
  return data.id as string;
}

// Unaffected call: completely unrelated external endpoint.
export async function pingStatusPage(): Promise<number> {
  const res = await axios.get("https://status.example.org/api/v2/summary.json");
  return res.status;
}
