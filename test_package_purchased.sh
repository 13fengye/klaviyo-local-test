#!/bin/bash
set -a; source .env; set +a

curl -X POST ${BASE_URL}/api/events \
  -H "Content-Type: application/json" \
  -d '{
    "action": "order.completed",
    "tenant": "onerebel_sandbox",
    "event_datetime": "2026-12-03T02:26:18.291209Z",
    "order": {
        "id": "9961",
        "type": "order",
        "currency": "GBP",
        "customer": {
            "id": "35986",
            "type": "profile",
            "address_line1": null,
            "address_line2": null,
            "address_line3": null,
            "address_sorting_code": null,
            "archived_at": null,
            "birth_date": null,
            "city": null,
            "company_name": null,
            "country": null,
            "created_datetime": "2026-11-27T03:49:05.574857Z",
            "email": "zhentong+10@leisurelab.co.uk",
            "emergency_contact_email": null,
            "emergency_contact_name": null,
            "emergency_contact_phone": null,
            "emergency_contact_relationship": null,
            "first_name": "Peng",
            "formatted_address": [],
            "full_name": "Peng Zhentong",
            "gender": null,
            "home_location": {
                "id": "48770",
                "type": "location",
                "name": "ANGEL",
                "region": {
                    "id": "48552",
                    "type": "region",
                    "name": "UNITED KINGDOM"
                },
                "timezone": "Europe/London"
            },
            "is_external_user": false,
            "is_opted_in_to_marketing": true,
            "is_opted_in_to_sms": true,
            "last_name": "Zhentong",
            "merged_datetime": null,
            "merged_into_profile": null,
            "phone_number": "+441236549589",
            "postal_code": null,
            "state_province": null,
            "customer_locations": [
                {
                    "location_id": "48770",
                    "context": "home_location",
                    "event_datetime": "2026-11-27 03:49:06.288093+00:00"
                },
                {
                    "location_id": "48770",
                    "context": "purchase_location",
                    "event_datetime": "2026-12-01 09:48:15.591314+00:00"
                },
                {
                    "location_id": "48774",
                    "context": "reservation_location",
                    "event_datetime": "2026-12-01 09:49:09.861078+00:00"
                }
            ],
            "pronouns": null,
            "employee": null
        },
        "discount_total": "0.00",
        "discounts": [],
        "location": {
            "id": "48770",
            "type": "location",
            "name": "ANGEL",
            "region": {
                "id": "48552",
                "type": "region",
                "name": "UNITED KINGDOM"
            },
            "timezone": "Europe/London"
        },
        "number": "6QXH-5C23-5LJM",
        "order_datetime": "2026-12-02T02:26:17.684546Z",
        "order_lines": [
            {
                "id": "10079",
                "type": "order_line",
                "line_subtotal": "15.00",
                "line_total": "18.00",
                "options": [],
                "product": {
                    "id": "15423",
                    "type": "product",
                    "name": "Liverpool Triple",
                    "sku": "euston-triple-credits-636",
                    "num_in_stock": 0,
                    "product_type": "Credits"
                },
                "quantity": 1,
                "status": "Completed",
                "unit_subtotal": "15.00",
                "unit_total": "18.00"
            }
        ],
        "payment_sources": [
            {
                "name": "Visa ending in 4242",
                "amount": "18.00",
                "bankcard_id": null
            }
        ],
        "refund_sources": [],
        "refund_total": "0.00",
        "status": "Completed",
        "subtotal": "15.00",
        "tax_total": "3.00",
        "taxes": [
            {
                "name": "ANGEL Tax - Credits",
                "amount": "3.00"
            }
        ],
        "total": "18.00",
        "broker": {
            "id": "35986",
            "name": "Peng Zhentong",
            "email": "zhentong+10@leisurelab.co.uk"
        },
        "partner": {
            "id": "41415",
            "name": "ANGEL"
        }
    }
}'